// A /fork with the agent view open copies the session into a background session: upstream starts
// a background process on the copied conversation (--resume --fork-session), and a background
// session offers the task tools (TaskCreate, TaskGet, TaskList, TaskUpdate) whatever its model,
// where a session in the foreground offers them by its model. No registry model is one of
// upstream's task-tool models, so the session a GPT /fork copied did not have them: the background
// session's first request changed the tool list ahead of the whole copied history and re-sent it
// uncached (final review I3, D3; ruling 110 (b), the owner's choice). A background session on a
// registry model that continues a copied session keeps that session's tool set: upstream's
// background rule gives way, and the tools follow what the foreground rule gives (the model, the
// user's opt-in, the env), as they did in the session it copied (patch 86). Any other background
// session keeps upstream's rule exactly: one on a model of ours, and a fresh one on a registry
// model (a new agent-view session, a background job), which has no copied prefix to keep (re-review
// n2, ruling 111).
//
// A copied session is one that continues another session's conversation under its own id, as the
// resume records it (continuesAnotherSession, meow-cache-key-id.js: keyResumedSession reads
// upstream's requestSessionId on the copied messages, the record the fork keys its cache on).
//
// Decided on every call, from the session's current main loop model and that record. Not once per
// process: the background session evaluates the switch before its resume has restored the copied
// session's model and recorded the copy (it reads the default model first), so a decision fixed at
// the first call would be the default model's. A later model change moves the tools with the
// model, as it does in a foreground session; a model change re-sends the history anyway, so that
// costs no extra cache miss.
// ASCII only.
import { continuesAnotherSession } from "./meow-cache-key-id.js";
import { NATIVE_PROVIDER, runProvider } from "./meow-subagent-guide.js";

// Whether a background session offers the task tools by upstream's background rule. `mainLoopModel`
// reads the session's main loop model id (upstream's getMainLoopCanonical): a session that
// continues a copied session on a registry model does not, any other does. A model of ours is told
// by its family (runProvider), so it never builds the registry. A read that fails or gives no model
// is upstream's rule.
export function backgroundTaskTools(mainLoopModel) {
  try {
    if (!continuesAnotherSession()) return true;
  } catch {
    return true;
  }
  let model;
  try {
    model = mainLoopModel();
  } catch {
    return true;
  }
  if (typeof model !== "string" || model === "") return true;
  try {
    return runProvider(model) === NATIVE_PROVIDER;
  } catch {
    return true;
  }
}
