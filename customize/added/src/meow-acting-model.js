// The model whose turn made a tool call, and the auto-mode classifier's view of it (spec section 3,
// "Calls outside the main loop"; patch 77-provider-helpers.js).
//
// A permission check sees the call's tool use context. actingModelOf reads the model of the loop
// that made the call from it: a subagent's or teammate's own model, else the main loop's. The
// check hands that model to the classifier in the options it passes (ACTING_KEY), and the
// classifier runs the whole of its judgment inside a scope that holds it, so every read of the
// classifier's model or of its local switch during that judgment sees the call, not only the
// session:
//   - a call made by a registry model keeps the local classifier on (upstream's session-wide
//     switch would leave it without any verdict: a registry model's call gets no API-side one);
//   - the classifier then runs on the foreignClassifierModel setting, never on the registry model;
//   - in a delegated session a registry id is never one of the models allowed to check, and
//     where any model may check as long as it is the session default, a registry default goes
//     through the same rule. A first-party default stays the default even while a registry call
//     is judged: it is served, and dropping it would leave that call only models the session may
//     not be served (cooled down one by one, then unavailable, or the session ended).
// A call whose model is unknown, or a call made outside any scope, is judged by the main loop
// model alone, as before.
//
// Two readers, for two uses:
//   - actingModelOf falls back to the context's loop model and its options' main loop model. A
//     child context inherits its parent's options, so that last fallback can name the parent's
//     model: right for the classifier, whose fallback is the main loop anyway.
//   - actingModelStrict reads only what names the call's own loop (its model facts, else its
//     last model layer) and gives undefined otherwise; actsForeign uses it. A decision that
//     loosens a check for a registry call (Task 5c: auto mode runs as yolo) takes these, at the
//     permission check, on the permission context computeToolPermissionDecision receives (the
//     tool use context). Never at getEffectivePermissionMode: the ToolPermissionContext there
//     carries no model.
import { AsyncLocalStorage } from "node:async_hooks";
import { foreignProviderOf } from "./meow-models.js";
import { classifierModelId, normalizeSubagentSettings, readSubagentSettings } from "./meow-subagent-settings.js";

// The option a permission check adds to the classifier's options.
export const ACTING_KEY = "meowActingModel";

const value = (v) => (typeof v === "function" ? v() : v);
const named = (m) => (typeof m === "string" && m !== "" ? m : undefined);

// The model of the loop whose call `context` (a tool use context) carries: the model its requests
// go out on (modelFacts.model), else its last model layer's, else its loop model, else its
// options' main loop model. undefined when none is a model name or reading one throws.
export function actingModelOf(context) {
  if (!context || typeof context !== "object") return undefined;
  try {
    const layer = Array.isArray(context.permissionLayers) ? context.permissionLayers.findLast((l) => l?.kind === "model") : undefined;
    for (const read of [() => value(context.modelFacts)?.model, () => layer?.mainLoopModel, () => value(context.loopModel), () => context.options?.mainLoopModel]) {
      const model = named(read());
      if (model !== undefined) return model;
    }
  } catch {}
  return undefined;
}

// The model of the loop whose call `context` carries, from what names that loop alone: its model
// facts (the model its requests go out on), else its last model layer's. Never the loop model or
// the options' main loop model, which a child may inherit. undefined when neither names a model
// or reading one throws.
export function actingModelStrict(context) {
  if (!context || typeof context !== "object") return undefined;
  try {
    const facts = named(value(context.modelFacts)?.model);
    if (facts !== undefined) return facts;
    const layer = Array.isArray(context.permissionLayers) ? context.permissionLayers.findLast((l) => l?.kind === "model") : undefined;
    return named(layer?.mainLoopModel);
  } catch {
    return undefined;
  }
}

// Whether the call `context` carries was made by a registry model, by actingModelStrict: an
// unknown model is not one.
export const actsForeign = (context) => foreignProviderOf(actingModelStrict(context)) !== null;

// The judged call, held for the classifier's own judgment. Read it only from code that runs as
// part of that judgment (the classifier's switch and model choice): a timer, a cached promise or
// any other work started inside the scope inherits the store and would keep seeing that call's
// model after the judgment is over.
const judging = new AsyncLocalStorage();

// Whether a classifier judgment with these options must run in a scope of its own: its call was
// made by a registry model, or it runs inside another judgment's scope (which must not lend it
// that call's model). A call by a first-party model outside any scope runs as upstream runs it.
export function needsJudgingScope(options) {
  const store = judging.getStore();
  if (store !== undefined) return store.options !== options;
  return foreignProviderOf(options?.[ACTING_KEY]) !== null;
}

// Runs `run` with the call these options carry as the judged call.
export const judgeInScope = (options, run) => judging.run({ options, model: named(options?.[ACTING_KEY]) }, run);

// The model of the call being judged; undefined outside a judgment or when the check named none.
export const judgedModel = () => judging.getStore()?.model;

// Whether the call being judged was made by a registry model.
export const judgesForeignCall = () => foreignProviderOf(judgedModel()) !== null;

// Whether a delegated session's classifier must not take `model` (the session default) as its
// default: it is a registry id. The judged call's model does not count (see above).
export const swapsClassifierDefault = (model) => foreignProviderOf(model) !== null;

// The foreignClassifierModel setting; its default while the settings cannot be read (a delegated
// session's pick must not throw: upstream reads a throw there as "no model may check").
function foreignClassifierModel() {
  try {
    return readSubagentSettings().foreignClassifierModel;
  } catch {
    return normalizeSubagentSettings(null).foreignClassifierModel;
  }
}

// The model the classifier takes as the session default: the foreignClassifierModel setting's
// full id in place of `model` when swapsClassifierDefault, else `model` itself.
export const classifierDefault = (model) => (swapsClassifierDefault(model) ? classifierModelId(foreignClassifierModel()) : model);
