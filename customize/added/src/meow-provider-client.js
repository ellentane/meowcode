// The composition root of the provider seam: the options patch 75 hands upstream's own SDK class
// when the client factory is asked for a registry id, and the providers registered with the
// fetch. The client carries no first-party credential and resolves none: apiKey and authToken are
// null, both auth headers are explicitly omitted, and __auth is an empty auth state (as
// upstream's own clients carry), which turns off the SDK's default-credential lookup (a
// first-party profile from ANTHROPIC_CONFIG_DIR or ~/.config/anthropic). Its base URL is a
// placeholder the fetch never connects to: the fetch reads only the method, path, body and
// signal of what the SDK sends, never a header. ASCII only.
import { registryEntry } from "./meow-models.js";
import { providerCacheKey } from "./meow-provider-cache-key.js";
import { createProviderFetch, registerProvider } from "./meow-provider-fetch.js";
import { fakeAuth, fakeBaseUrl, fakeTranslator } from "./meow-fake-wire.js";
import { getAxiosProxyOptions } from "./vendor/axios/axios.js";
import { logDebug } from "./utils/filesystem/safe-path-io.js";

export const PLACEHOLDER_BASE_URL = "http://meowcode-provider.invalid";

const DEFAULT_TIMEOUT_MS = 600000;

// Plan 1b registers OpenAI here.
if (fakeBaseUrl()) registerProvider("fake", { translator: fakeTranslator, auth: fakeAuth });

// As upstream reads it: API_TIMEOUT_MS when a positive integer, else ten minutes.
function timeoutMs() {
  const raw = process.env.API_TIMEOUT_MS;
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

// The main loop's agentId is the session id (createMainAgentContext), so the cache key follows
// the session for the main loop and the subagent's own id otherwise; it is a salted hash of that
// id (meow-provider-cache-key.js), never the id the first-party API also receives.
// The client's timeout goes to the fetch too: a fold reply gives up before it (and before
// upstream's own cut).
export function foreignClientOptions(provider, { model, maxRetries, querySource, agentContext }) {
  const timeout = timeoutMs();
  const log = (line) => logDebug(line);
  const fetch = createProviderFetch(
    { provider, model: registryEntry(model).id, querySource, cacheKey: providerCacheKey(agentContext?.agentId, log), timeoutMs: timeout },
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
