// The composition root of the provider seam: the options patch 75 hands upstream's own SDK class
// when the client factory is asked for a registry id, and the providers registered with the
// fetch. The client carries no first-party credential and resolves none: apiKey and authToken are
// null, both auth headers are explicitly omitted, and __auth is an empty auth state (as
// upstream's own clients carry), which turns off the SDK's default-credential lookup (a
// first-party profile from ANTHROPIC_CONFIG_DIR or ~/.config/anthropic). Its base URL is a
// placeholder the fetch never connects to: the fetch reads only the method, path, body and
// signal of what the SDK sends, never a header. ASCII only.
//
// OpenAI (Plan 1b) is registered here with the process's one auth, built from upstream's lock,
// exit cleanup, shutdown flag, proxy options and debug log. Start-up never asks for a token and
// never refreshes one (controller ruling 14): it only rewrites a v1 token file as v2 and, in an
// interactive session whose stored token is still good, lists the account's models when the
// cached list is stale.
import { registryEntry, reloadForeignList, setForeignSettingsReader } from "./meow-models.js";
import { REFRESH_AHEAD_S, activeRecord, createOpenAIAuth, isSignedIn, readStore, upgradeStoreFile } from "./meow-openai-auth.js";
import { MODEL_LIST_MAX_AGE_S, fetchModelList, readModelCache, writeModelCache } from "./meow-openai-models.js";
import { openaiTranslator } from "./meow-openai-wire.js";
import { providerCacheKey } from "./meow-provider-cache-key.js";
import { createProviderFetch, registerProvider } from "./meow-provider-fetch.js";
import { fakeAuth, fakeBaseUrl, fakeTranslator } from "./meow-fake-wire.js";
import { readSubagentSettings } from "./meow-subagent-settings.js";
import { acquireFileLock } from "./settings/policy/managed-settings-policy.js";
import { isCleanupDraining, logDebug, registerExitCleanup } from "./utils/filesystem/safe-path-io.js";
import { getAxiosProxyOptions } from "./vendor/axios/axios.js";
import { currentSessionId, isNonInteractive, setIsInteractive as isInteractivityDecided } from "./vendor/lodash/is-equal.js";

export const PLACEHOLDER_BASE_URL = "http://meowcode-provider.invalid";

const DEFAULT_TIMEOUT_MS = 600000;
const MODEL_LIST_WAIT_MS = 30000;
// How long start-up waits for upstream to decide whether the session is interactive (it decides
// once the command line is read, after this module has loaded), and how often it looks.
const INTERACTIVITY_WAIT_MS = 60000;
const INTERACTIVITY_POLL_MS = 100;

const log = (line) => logDebug(line);
const lock = (file, opts) => acquireFileLock(file, opts);

// The token request's transport: upstream's proxy settings, the caller's signal passed through
// (the auth's 60 s deadline aborts it and then releases the token lock, so the socket must close
// with it), no retry and no deadline of its own.
export function tokenTransport(url, init) {
  return fetch(url, { ...init, ...getAxiosProxyOptions({ forAnthropicAPI: false, url: String(url) }), signal: init?.signal });
}

// The process's OpenAI auth. holdExit keeps an in-flight refresh in upstream's exit cleanup (and
// gives back its unregister); exiting stops a refresh from starting once shutdown has begun.
export const openaiAuth = createOpenAIAuth({
  lock,
  fetchImpl: tokenTransport,
  now: Date.now,
  log,
  holdExit: (p) => registerExitCleanup(() => p.catch(() => {})),
  exiting: isCleanupDraining,
});

if (fakeBaseUrl()) registerProvider("fake", { translator: fakeTranslator, auth: fakeAuth });
registerProvider("openai", { translator: openaiTranslator, auth: openaiAuth });
setForeignSettingsReader(() => readSubagentSettings());

// As upstream reads it: API_TIMEOUT_MS when a positive integer, else ten minutes.
function timeoutMs() {
  const raw = process.env.API_TIMEOUT_MS;
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

const nonEmpty = (value) => typeof value === "string" && value !== "";

// The id a request's provider cache key is made from: a fork that continues its parent's prefix
// carries the parent's id as meowCacheKey (Plan 1c); otherwise the agent's own id (the main
// loop's agentId is the session id, createMainAgentContext); otherwise the session id.
export function cacheKeyOf(agentContext) {
  if (nonEmpty(agentContext?.meowCacheKey)) return agentContext.meowCacheKey;
  if (nonEmpty(agentContext?.agentId)) return agentContext.agentId;
  return currentSessionId();
}

// The ctx createProviderFetch gets. cacheKey is a salted hash of cacheKeyOf's id
// (meow-provider-cache-key.js), never the id the first-party API also receives, and it is the
// only key that leaves the process. streamKey, the agent's own id, stays in the process: it keeps
// a fork that shares its parent's cacheKey apart for the cache monitor. The client's timeout goes
// to the fetch too: a fold reply gives up before it (and before upstream's own cut).
export function foreignFetchContext(provider, { model, querySource, agentContext }) {
  return {
    provider,
    model: registryEntry(model).id,
    querySource,
    cacheKey: providerCacheKey(cacheKeyOf(agentContext), log),
    streamKey: nonEmpty(agentContext?.agentId) ? agentContext.agentId : cacheKeyOf(agentContext),
    timeoutMs: timeoutMs(),
  };
}

export function foreignClientOptions(provider, { model, maxRetries, querySource, agentContext }) {
  const timeout = timeoutMs();
  const fetch = createProviderFetch(
    foreignFetchContext(provider, { model, querySource, agentContext }),
    { fetchOptionsFor: (url) => getAxiosProxyOptions({ forAnthropicAPI: false, url }), log },
  );
  return {
    apiKey: null,
    authToken: null,
    __auth: { provider: null, tokenCache: null, resolution: null, error: null, extraHeaders: {} },
    defaultHeaders: { Authorization: null, "X-Api-Key": null },
    baseURL: PLACEHOLDER_BASE_URL,
    maxRetries,
    timeout,
    dangerouslyAllowBrowser: true,
    fetch,
  };
}

// Lists the account's models into the model cache when the cache is stale, with the stored access
// token only, and only while that token is good and not yet due for a refresh: it never refreshes.
// "fresh" (the cache is young enough), "refreshed", "skipped" (the token is expired or due: no
// request), "signed-out" or "failed" (logged).
export async function refreshModelsIfStale({ now = Date.now, fetchImpl = tokenTransport } = {}) {
  try {
    const store = readStore();
    if (!isSignedIn(store)) return "signed-out";
    const clientId = store.active_client_id;
    const record = activeRecord(store);
    const nowS = Math.floor(now() / 1000);
    const cached = readModelCache(clientId);
    if (cached && nowS - cached.fetchedAt < MODEL_LIST_MAX_AGE_S) return "fresh";
    const token = record.access_token;
    if (!nonEmpty(token) || !Number.isFinite(record.expires_at) || nowS >= record.expires_at - REFRESH_AHEAD_S) return "skipped";
    const rows = await fetchModelList({ token, fetchImpl: (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(MODEL_LIST_WAIT_MS) }) });
    if (!rows.length) {
      log("[meow-provider] openai: the model list was empty; the cached list is kept");
      return "failed";
    }
    writeModelCache(clientId, rows, { nowS: Math.floor(now() / 1000) });
    reloadForeignList();
    return "refreshed";
  } catch (e) {
    log(`[meow-provider] openai: the model list was not refreshed (${String(e?.message ?? e).slice(0, 200)})`);
    return "failed";
  }
}

// Whether upstream decided the session is interactive; false when it has not decided within
// INTERACTIVITY_WAIT_MS (a session that never reads a command line lists nothing). Until it
// decides, isNonInteractive() answers true. (isInteractivityDecided is the tree's
// setIsInteractive, which only reads launchOptions.isInteractivityDecided().)
async function interactiveSession() {
  const decided = () => {
    try {
      return isInteractivityDecided() === true;
    } catch {
      return false;
    }
  };
  for (let waited = 0; !decided(); waited += INTERACTIVITY_POLL_MS) {
    if (waited >= INTERACTIVITY_WAIT_MS) return false;
    await new Promise((resolve) => setTimeout(resolve, INTERACTIVITY_POLL_MS).unref?.());
  }
  try {
    return isNonInteractive() === false;
  } catch {
    return false;
  }
}

async function startUp() {
  try {
    await upgradeStoreFile({ lock });
  } catch (e) {
    log(`[meow-provider] openai: the token file was not upgraded (${String(e?.message ?? e).slice(0, 200)})`);
  }
  try {
    if (await interactiveSession()) await refreshModelsIfStale();
  } catch (e) {
    log(`[meow-provider] openai: start-up upkeep failed (${String(e?.message ?? e).slice(0, 200)})`);
  }
}

setTimeout(() => {
  startUp().catch(() => {});
}, 0).unref?.();
