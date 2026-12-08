// The id a provider request's prompt cache key is made from. meow-provider-cache-key.js salts and
// hashes it once (ruling 40) and meow-provider-client.js sends the hash; the id itself never
// leaves the process. Nothing runs on import and nothing here does I/O, so the upstream modules
// that build agent contexts can import it (patch 53) without pulling in the provider composition
// root. ASCII only.
//
// The rule (spec 6 (a), controller rulings 15 and 73): a request that continues a prompt prefix
// keys on the id that prefix was sent under, or the whole history goes uncached.
//   - A fork that continues its parent's prefix carries the parent's key as meowCacheKey: the
//     Agent tool's inheriting forks, launchForkedSubagent's (/fork, /subtask, /btw, artifact
//     comments) and resumed forks (patch 53).
//   - Otherwise an agent keys on its own id: a fresh or briefed subagent, and the main loop, whose
//     agentId is the session id (createMainAgentContext). With no agent id, the session's.
//   - A session that continues another session's conversation under a new id (--resume
//     --fork-session, a background fork, /branch) keys on the session it continues: its id maps
//     to that session's key, so a fork of a fork keys on the first. /branch records it where it
//     makes the new id (keyForkedSession); every resume derives it from the conversation it loads
//     (keyResumedSession), which also finds it again on a later --resume of the forked session.
import { currentSessionId } from "./vendor/lodash/is-equal.js";

const nonEmpty = (value) => typeof value === "string" && value !== "";

// session id -> the key of the session whose conversation it continues
const sessionKeys = new Map();
const sessionKeyOf = (sessionId) => sessionKeys.get(sessionId) ?? sessionId;

export function cacheKeyOf(agentContext) {
  if (nonEmpty(agentContext?.meowCacheKey)) return agentContext.meowCacheKey;
  return sessionKeyOf(nonEmpty(agentContext?.agentId) ? agentContext.agentId : currentSessionId());
}

// The id the cache monitor keeps a request's stream under (ruling 49): the agent's own id, and
// with none the session's own, so a fork that shares its parent's key, and a forked session that
// shares its origin's, is still a stream of its own.
export function streamKeyOf(agentContext) {
  if (nonEmpty(agentContext?.agentId)) return agentContext.agentId;
  if (nonEmpty(agentContext?.meowCacheKey)) return agentContext.meowCacheKey;
  return currentSessionId();
}

// Session `sessionId` continues the conversation of session `originId`, so its main loop keys on
// whatever `originId`'s does. A session never keys on itself through a loop.
export function keyForkedSession(sessionId, originId) {
  if (!nonEmpty(sessionId) || !nonEmpty(originId)) return;
  const key = sessionKeyOf(originId);
  if (key === sessionId) sessionKeys.delete(sessionId);
  else sessionKeys.set(sessionId, key);
}

// Whether session `sessionId` continues another session's conversation under its own id: a
// session --resume --fork-session started (the background session of /fork among them), a /branch,
// or a later --resume of one, as keyForkedSession and keyResumedSession recorded it. A session
// that started fresh, or that resumes a conversation of its own, does not.
export function continuesAnotherSession(sessionId = currentSessionId()) {
  return nonEmpty(sessionId) && sessionKeys.has(sessionId);
}

// The session an assistant message's request was sent in, as upstream reads it when it writes a
// message of one session into another's transcript (tIt, transcript-storage-append-history.js):
// requestSessionId, else /branch's forkedFrom, else the message's own sessionId.
function requestSessionOf(message) {
  if (message?.type !== "assistant") return null;
  const from = message.forkedFrom && typeof message.forkedFrom === "object" ? message.forkedFrom.sessionId : undefined;
  return [message.requestSessionId, from, message.sessionId].find(nonEmpty) ?? null;
}

// A resume loaded `messages` into the session `sessionId` (every resume calls this once the
// session's id is final, patch 53). When the conversation's first request was sent in another
// session, this session continues that one's prefix and keys on it. A forked session's
// transcript keeps the record: upstream writes requestSessionId on every message it copied in,
// and /branch writes forkedFrom, so a later --resume of it finds the same key. A conversation
// of the session's own leaves what is recorded alone: /branch's resume hands over its messages
// already renamed to the new session, after keyForkedSession has keyed it.
export function keyResumedSession(messages, sessionId = currentSessionId()) {
  if (!Array.isArray(messages)) return;
  for (const message of messages) {
    const origin = requestSessionOf(message);
    if (origin === null) continue;
    if (origin !== sessionId) keyForkedSession(sessionId, origin);
    return;
  }
}

// Tests only: forget every session's key.
export function _resetSessionKeys() {
  sessionKeys.clear();
}
