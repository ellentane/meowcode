// A /fork with the agent view open copies the session into a background session: upstream starts
// a background process on the copied conversation (--resume --fork-session), and a background
// session offers the task tools (TaskCreate, TaskGet, TaskList, TaskUpdate) whatever its model,
// where a session in the foreground offers them by its model. No registry model is one of
// upstream's task-tool models, so the session a GPT /fork copied did not have them: the background
// session's first request changed the tool list ahead of the whole copied history and re-sent it
// uncached (final review I3, D3; ruling 110 (b), the owner's choice). On a registry model the
// background session keeps the copied session's tool set: upstream's background rule gives way, and
// the tools follow what the foreground rule gives (the model, the user's opt-in, the env), as they
// did in the session it copied (patch 86). On a model of ours upstream's background rule holds
// exactly.
//
// Decided on every call, from the session's current main loop model. Not once per process: the
// background session evaluates the switch before its resume has restored the copied session's
// model (it reads the default model first), so a decision fixed at the first call would be the
// default model's. A later model change moves the tools with the model, as it does in a foreground
// session; a model change re-sends the history anyway, so that costs no extra cache miss.
// ASCII only.
import { foreignProviderOf } from "./meow-models.js";

// Whether a background session offers the task tools by upstream's background rule. `mainLoopModel`
// reads the session's main loop model id (upstream's getMainLoopCanonical): a registry model's
// session does not, any other does. A read that fails or gives no model is upstream's rule.
export function backgroundTaskTools(mainLoopModel) {
  let model;
  try {
    model = mainLoopModel();
  } catch {
    return true;
  }
  if (typeof model !== "string" || model === "") return true;
  try {
    return foreignProviderOf(model) === null;
  } catch {
    return true;
  }
}
