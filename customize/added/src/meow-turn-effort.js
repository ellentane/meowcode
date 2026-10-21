// An agent's own effort, sent as a per-message effort marker instead of the request's top-level
// effort. A fork shares the parent's prompt cache only while its requests look like the
// parent's, and the top-level output_config.effort is part of that: change it and every cached
// message is written again. So a fork that runs at another effort keeps the parent's top-level
// value and states its own in the marker the per-message effort beta puts at the start of its
// turn. The launch records the effort here by agent id; the request builder reads it for every
// request of that agent (one request alone is not enough: the next turn would get the parent's
// marker back). Where the model or provider has no per-message effort, the request builder sends
// it top-level instead and the fork pays one cache write.
const own = new Map();

export function setOwnTurnEffort(agentId, effort) {
  if (typeof agentId !== "string" || !agentId) return;
  if (typeof effort === "string" && effort) own.set(agentId, effort);
  else own.delete(agentId);
}

export function ownTurnEffort(agentId) {
  return typeof agentId === "string" ? own.get(agentId) : undefined;
}
