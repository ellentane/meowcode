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
// never refreshes one (controller ruling 14): it only rewrites a v1 token file as v2 (on import)
// and, once upstream has decided the session is interactive (patch 82 calls
// startUpDecided), lists the account's models when the cached list is stale and the stored
// token is still good.
//
// Every OpenAI reply's headers go to recordOpenAIReply (meow-usage-providers.js), which keeps the
// plan's rate-limit windows for /usage when OpenAI sends them; that costs no request.
//
// Google (Plan 2) is registered after it (registerGoogle) with the process's one Google auth
// (meow-gemini-auth.js, agy's keyring login), behind a delegating auth that starts one background
// refresh of the model list once the process's first Google request has its token. A process that
// never makes a Google request never calls Google and never runs secret-tool or agy: registering,
// signedIn() and wire() read only the link record. The Code Assist calls other than generation
// (the model list here, /gemini's calls) go through the same proxy-aware transport as OpenAI's
// token requests, and the Google auth writes to the same debug log.
import { cacheKeyOf, streamKeyOf } from "./meow-cache-key-id.js";
import { cacheMonitor, geminiCacheMonitor } from "./meow-cache-monitor.js";
import { setGeminiTransport } from "./meow-gemini-api.js";
import { geminiAuth, setGeminiAuthLog } from "./meow-gemini-auth.js";
import { refreshGoogleList } from "./meow-gemini-models.js";
import { geminiTranslator } from "./meow-gemini-wire.js";
import { registryEntry, reloadForeignList, setForeignLog, setForeignSettingsReader } from "./meow-models.js";
import { REFRESH_AHEAD_S, activeRecord, createOpenAIAuth, isSignedIn, readStore, upgradeStoreFile } from "./meow-openai-auth.js";
import { MODEL_LIST_MAX_AGE_S, fetchModelList, readModelCache, writeModelCache } from "./meow-openai-models.js";
import { openaiTranslator } from "./meow-openai-wire.js";
import { providerCacheKey } from "./meow-provider-cache-key.js";
import { createProviderFetch, registerProvider } from "./meow-provider-fetch.js";
import { searchStreamKey, withNativeSearch } from "./meow-provider-search.js";
import { recordOpenAIReply } from "./meow-usage-providers.js";
import { fakeAuth, fakeBaseUrl, fakeTranslator } from "./meow-fake-wire.js";
import { readSubagentSettings } from "./meow-subagent-settings.js";
import { setSubagentSettingsReader } from "./meow-subagent-guide.js";
import { acquireFileLock } from "./settings/policy/managed-settings-policy.js";
import { isCleanupDraining, logDebug, registerExitCleanup } from "./utils/filesystem/safe-path-io.js";
import { getAxiosProxyOptions } from "./vendor/axios/axios.js";

// The id a request's cache key is made from lives in a module with no side effects, so the
// upstream files that build agent contexts import it from there (meow-cache-key-id.js); it is
// handed out here too, as before.
export { cacheKeyOf };

export const PLACEHOLDER_BASE_URL = "http://meowcode-provider.invalid";

const DEFAULT_TIMEOUT_MS = 600000;
const MODEL_LIST_WAIT_MS = 30000;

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

// Each translator is wrapped for WebSearch's inner request (meow-provider-search.js): the
// provider's own search, or a refusal where it has none (the fake provider).
if (fakeBaseUrl()) registerProvider("fake", { translator: withNativeSearch("fake", fakeTranslator), auth: fakeAuth });
registerProvider("openai", { translator: withNativeSearch("openai", openaiTranslator), auth: openaiAuth, monitor: cacheMonitor, observe: (reply) => recordOpenAIReply(reply, { log }) });
setForeignSettingsReader(() => readSubagentSettings());
setSubagentSettingsReader(() => readSubagentSettings());
setForeignLog(log);

const said = (e) => String(e?.message ?? e).slice(0, 200);

// The list refresh registerGoogle starts by default: the cached list fetched again when it is older
// than an hour (refreshGoogleList decides); true when it wrote the cache.
const refreshGoogleListNow = ({ token, project }) => refreshGoogleList({ token, project, now: Date.now(), log });

// Registers Google with the fetch: the Gemini translator, Google's cache monitor and an auth that
// hands token, refresh, wire and signedIn to deps.auth. After the first token() that gives a token
// it starts deps.refreshList({ token, project }) once, in the background (never awaited, its
// failure only logged), and reloads the registry whenever that wrote the list, so the
// listed ids and upstream's catalog follow the new list in this process (controller ruling 114).
// signedIn() reads only the link record; an auth without one counts as signed in, as the fetch
// treats it.
export function registerGoogle({ auth = geminiAuth, refreshList = refreshGoogleListNow } = {}) {
  let listStarted = false;
  function startList(token) {
    if (listStarted) return;
    listStarted = true;
    let project = null;
    try {
      project = auth.wire?.()?.project ?? null;
    } catch {}
    if (typeof project !== "string" || project === "") {
      log("[meow-provider] google: the model list was not refreshed (the link record has no project)");
      return;
    }
    // Started on a microtask, never awaited: the request that asked for the token goes on at once.
    // No timer of its own holds the process open (the Code Assist call's deadline is an
    // AbortSignal.timeout, which does not), so a -p run that is done does not wait for the list.
    Promise.resolve()
      .then(() => refreshList({ token, project }))
      .then((wrote) => { if (wrote === true) reloadForeignList(); })
      .catch((e) => log(`[meow-provider] google: the model list was not refreshed (${said(e)})`));
  }
  const delegating = {
    async token() {
      const token = await auth.token();
      if (typeof token === "string" && token !== "") startList(token);
      return token;
    },
    refresh: (observed) => auth.refresh(observed),
    wire: () => auth.wire?.() ?? {},
    signedIn: () => (typeof auth.signedIn === "function" ? auth.signedIn() : true),
  };
  registerProvider("google", { translator: withNativeSearch("google", geminiTranslator), auth: delegating, monitor: geminiCacheMonitor });
}

setGeminiTransport(tokenTransport);
setGeminiAuthLog(log);
registerGoogle();

// As upstream reads it: API_TIMEOUT_MS when a positive integer, else ten minutes.
function timeoutMs() {
  const raw = process.env.API_TIMEOUT_MS;
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

const nonEmpty = (value) => typeof value === "string" && value !== "";

// The ctx createProviderFetch gets. cacheKey is a salted hash of cacheKeyOf's id
// (meow-provider-cache-key.js), never the id the first-party API also receives, and it is the
// only key that leaves the process. streamKey, the agent's own id (the session's own for the
// main loop), stays in the process: it keeps a fork that shares its parent's cacheKey, and a
// forked session that shares its origin's, apart for the cache monitor, and WebSearch's inner
// request is a stream of its own there (searchStreamKey). The client's timeout goes
// to the fetch too: a fold reply gives up before it (and before upstream's own cut).
export function foreignFetchContext(provider, { model, querySource, agentContext }) {
  return {
    provider,
    model: registryEntry(model).id,
    querySource,
    cacheKey: providerCacheKey(cacheKeyOf(agentContext), log),
    streamKey: searchStreamKey(querySource, streamKeyOf(agentContext)),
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

const failed = (what, e) => log(`[meow-provider] openai: ${what} (${String(e?.message ?? e).slice(0, 200)})`);

// The v1 to v2 rewrite of the token file, once per process (it never refreshes).
let upgrade = null;
function upgradeOnce() {
  upgrade ??= upgradeStoreFile({ lock }).catch((e) => failed("the token file was not upgraded", e));
  return upgrade;
}

// Called once upstream has decided whether the session is interactive (patch 82, right after
// initializeClientState records it): an interactive session lists a stale model cache; -p and
// other non-interactive runs list nothing. Resolves once that start-up work is over, never
// rejects and never throws; a second call gets the first call's promise.
let decided = null;
export function startUpDecided(interactive) {
  decided ??= (async () => {
    await upgradeOnce();
    if (interactive === true) await refreshModelsIfStale();
  })().catch((e) => failed("start-up upkeep failed", e));
  return decided;
}

setTimeout(() => {
  upgradeOnce();
}, 0).unref?.();
