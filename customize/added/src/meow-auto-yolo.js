// Auto mode runs a registry model's calls as yolo (spec section 2 decision 4, section 3 "Calls
// outside the main loop"; patch 83-foreign-auto-yolo.js). While the session itself is in auto mode
// and a registry model made the call being checked (a main loop's or a subagent's), the call is
// decided as yolo mode decides it: upstream's bypass-permissions path with patch 47's guard
// (meow-yolo-gate.js), and every check upstream keeps in that mode (deny and ask rules, sandbox,
// peer isolation, restricted mode, safety checks). The session's own mode is the root app state's
// (final review C2, ruling 95): a subagent whose own context is in auto in a session that is not
// (upstream widens a Manual or dontAsk parent to an agent's declared `permissionMode: auto`) is
// decided as upstream decides that auto, by the classifier, and a running or resumed agent stops
// going yolo once the session leaves auto. Only while yolo is turned on:
//   - organization policy does not disable bypass mode (disableBypassPermissionsMode), and
//   - the session is not restricted, and
//   - the owner accepted yolo's consent once: upstream's own reader of that consent (the
//     skipDangerousModePermissionPrompt user setting the consent dialog writes, or the same key
//     in policy settings, or the older bypassPermissionsModeAccepted global flag), and
//   - the foreignAutoMode setting is "yolo" (the default; a config that can't be read counts as
//     "classifier").
// Otherwise the auto-mode classifier judges the call (on foreignClassifierModel, meow-acting-model.js).
//
// Where it is decided: the permission check (computeToolPermissionDecision) passes the context it
// checks with through autoAsYolo, which reads the call's own model strictly (actsForeign) and marks
// the context (YOLO_KEY) when the call goes yolo: the session's own permission context (read
// through SESSION_KEY on the tool surface the session's root context shares with every context
// under it, patch 83) is in auto mode with bypass available and not restricted, and the call's own
// context would be decided in auto mode. A call whose session can't be read keeps the classifier.
// The mark does nothing by itself: upstream's per-call rewrite of the tool permission context (the
// one that already turns an auto-mode context into the mode a call was requested in) sees it and
// gives that check a context in bypass mode, but only when the context would otherwise be in auto
// mode and not restricted. A resumed agent's mode cap (upstream makes bypass unavailable under it)
// does not stop that: the session decided bypass is available (final review minor 2). So every
// mode-dependent branch of the check agrees, and nothing else changes: the
// session's own mode (the indicator, shift+tab, the app state) stays auto, and a call made by a
// first-party model in the same session (a main loop, a subagent) goes on to the classifier. A
// call whose model is unknown is not a registry model's.
//
// The first call decided this way for each provider in a process queues one display-only row through the provider
// notices (takeProviderNotices, shown by the main query loop; never sent to a provider).
// ASCII only.
import { actingModelStrict, actsForeign } from "./meow-acting-model.js";
import { queueProviderNotice } from "./meow-cache-monitor.js";
import { foreignProviderOf, providerInfo } from "./meow-models.js";
import { readSubagentSettings } from "./meow-subagent-settings.js";
import { isBypassPermissionsModeDisabled } from "./settings/policy/bypass-permissions-disabled-message.js";
import { isManagedDangerousModePermissionPromptSkipped } from "./services/api/cloud/is-managed-dangerous-mode-permission-prompt.js";

// The key the permission check's context carries while its call goes yolo (patch 83 reads it).
export const YOLO_KEY = "meowAutoYolo";
// The key of the session's app state getter on a root context's tool surface (patch 83 writes it).
export const SESSION_KEY = "meowSessionState";

// The notice, naming the family of the provider whose call went yolo (PROVIDERS[p].family: GPT,
// Gemini); the fake provider has none and reads as "a foreign model".
export const autoYoloNotice = (family) => `Auto mode runs ${family ?? "a foreign model"} as yolo: no classifier, the yolo guard still stops machine-wrecking commands. /config to use the classifier instead.`;

// Pure: whether yolo is turned on, from what each condition reads now.
export const yoloTurnedOn = ({ policyDisabled, restricted, consented, setting } = {}) =>
  policyDisabled === false && restricted === false && consented === true && setting === "yolo";

// The foreignAutoMode setting; "classifier" while the settings cannot be read (final review minor
// 3): yolo needs the setting read, as it needs the consent read.
function foreignAutoMode() {
  try {
    return readSubagentSettings().foreignAutoMode;
  } catch {
    return "classifier";
  }
}

// Each condition's reader. A reader that throws counts as the safe answer (bypass disabled, no
// consent, the classifier), so a failed read keeps the classifier.
export const READERS = {
  policyDisabled: () => {
    try {
      return isBypassPermissionsModeDisabled() !== false;
    } catch {
      return true;
    }
  },
  consented: () => {
    try {
      return isManagedDangerousModePermissionPromptSkipped() === true;
    } catch {
      return false;
    }
  },
  setting: foreignAutoMode,
};

// What each condition reads now, for the call whose tool permission context (as the check sees
// it, unmarked) is `view`, in the session whose own one is `session`: either restricted counts.
export const yoloFacts = (view, read = READERS, session) => ({
  policyDisabled: read.policyDisabled(),
  restricted: view?.restricted === true || session?.restricted === true,
  consented: read.consented(),
  setting: read.setting(),
});

// The session's own tool permission context: the root app state's, through the getter its root
// context put on the tool surface (`rootToolSurface`) every context of the session shares, never a
// subagent's wrapped app state or its layers. Undefined when it can't be read.
export function sessionPermissions(context) {
  try {
    const get = context?.rootToolSurface?.[SESSION_KEY];
    return typeof get === "function" ? get()?.toolPermissionContext : undefined;
  } catch {
    return undefined;
  }
}

const noticed = new Set();
// The notice for the provider of `context`'s call, queued once per provider per process.
function notice(context) {
  try {
    const provider = foreignProviderOf(actingModelStrict(context));
    if (provider === null || noticed.has(provider)) return;
    noticed.add(provider);
    queueProviderNotice(autoYoloNotice(providerInfo(provider).family), "info");
  } catch {}
}
// For tests: the next call decided as yolo queues its provider's notice again.
export const _resetNotice = () => noticed.clear();

// The context the permission check goes on with. `context` is the tool use context the check
// received (enriched by it), `effective` upstream's reader of the tool permission context a check
// uses (getEffectiveToolPermissionContext). Decided afresh every time, from the context without
// any mark it may already carry: a copy marked with YOLO_KEY when its call was made by a registry
// model, the session itself is in auto mode with bypass available, the call's own context would be
// decided in auto mode, and yolo is turned on (upstream's rewrite turns that into bypass mode for
// this check alone); else the context unmarked. An unmarked context whose call no registry model
// made comes back as the very same object. Never throws: a failure gives the context unmarked.
export function autoAsYolo(context, effective, read = READERS) {
  let base = context;
  try {
    if (context !== null && typeof context === "object" && context[YOLO_KEY] !== undefined) base = { ...context, [YOLO_KEY]: false };
    if (!actsForeign(base)) return base;
    const session = sessionPermissions(base);
    if (session?.mode !== "auto" || session.isBypassPermissionsModeAvailable !== true) return base;
    const view = effective(base);
    if (view?.mode !== "auto") return base;
    if (!yoloTurnedOn(yoloFacts(view, read, session))) return base;
    const marked = { ...base, [YOLO_KEY]: true };
    if (effective(marked)?.mode !== "bypassPermissions") return base;
    notice(base);
    return marked;
  } catch {
    // base is the unmarked copy once one was made; a context that cannot even be copied (a
    // throwing getter: upstream's check already spread it to build it, so none gets here) as it is
    return base;
  }
}
