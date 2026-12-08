// The id a provider request's prompt cache key is made from. meow-provider-cache-key.js salts and
// hashes it once (ruling 40) and meow-provider-client.js sends the hash; the id itself never
// leaves the process. Nothing runs on import and nothing here does I/O, so the upstream modules
// that build agent contexts can import it (patch 53) without pulling in the provider composition
// root. ASCII only.
import { currentSessionId } from "./vendor/lodash/is-equal.js";

const nonEmpty = (value) => typeof value === "string" && value !== "";

// A fork that continues its parent's prefix carries the parent's id as meowCacheKey (Plan 1c);
// otherwise the agent's own id (the main loop's agentId is the session id,
// createMainAgentContext); otherwise the session id.
export function cacheKeyOf(agentContext) {
  if (nonEmpty(agentContext?.meowCacheKey)) return agentContext.meowCacheKey;
  if (nonEmpty(agentContext?.agentId)) return agentContext.agentId;
  return currentSessionId();
}
