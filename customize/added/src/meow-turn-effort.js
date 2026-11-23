// An agent's own effort, sent as a per-message effort marker. A fork shares the parent's prompt
// cache only while its requests look like the parent's. The marker the per-message effort beta
// puts at the start of the agent's turn states its level there; upstream (since 2.1.312) also
// copies the last marker's level to the request's top-level output_config.effort, so the
// top-level value moves with it. On a model that takes per-message effort (Opus 5.5, Fable 5.2)
// that leaves the cached prefix in place in practice. The launch records the effort here by agent
// id; the request builder reads it for every request of that agent (one request alone is not
// enough: the next turn would get the parent's marker back). Where the model or provider has no
// per-message effort, the request builder sends it top-level only, and on such a model a
// top-level change writes the cached prefix again: the fork pays one cache write.
const own = new Map();

export function setOwnTurnEffort(agentId, effort) {
  if (typeof agentId !== "string" || !agentId) return;
  if (typeof effort === "string" && effort) own.set(agentId, effort);
  else own.delete(agentId);
}

// A new agent under an id an earlier one had starts at its own effort, not at what was set for the
// earlier one: a teammate's id is its name in its team (`name@team`), so a team made again (after
// /clear, say) brings back the same ids. Each spawn clears the ids it starts under.
export function clearOwnTurnEffort(...agentIds) {
  for (const id of agentIds) if (typeof id === "string" && id) own.delete(id);
}

export function ownTurnEffort(agentId) {
  return typeof agentId === "string" ? own.get(agentId) : undefined;
}
