// The subagent and effort router settings, saved in the global config. The /config entries
// (patch 57-subagent-config.js) set most of them; the budgets and the audit model are set by hand.
// They are read back here for the rest of the subagent and router controls.
//   subagentMaxModel     haiku | sonnet | opus | fable, null = no cap
//   subagentMaxEffort    low | medium | high | xhigh, null = no cap ("max" is not a cap)
//   subagentPromptCheck  "on" | "warn" | "off"
//   routerMode           "off" | "shadow" | "on", default off
//   routerModel          a key of ROUTER_MODELS, default haiku-high
//   routerTiming         "step" | "points", default points
//   routerRows           true | false, default true (the router's transcript rows)
//   routerBudget         dollars a month for the router, default 20
//   routerAuditBudget    dollars a month for audits, default 5
//   routerAuditModel     a key of AUDIT_MODELS, default opus-medium
//   foreignClassifierModel  the auto-mode classifier's model while the main model, or the model
//                        whose call it judges, is a registry id: haiku | sonnet | opus | fable or
//                        a claude- id the registry does not own, default haiku (patch
//                        77-provider-helpers.js, meow-acting-model.js)
//   subagentProviders    the providers subagents may use: a list of openai | google (in that order),
//                        [] = none (so is a list with an unknown item), null = the default
//                        (openai when signed in at start)
//   foreignAutoMode      "yolo" | "classifier", default yolo: how auto mode runs a foreign model
//                        while yolo is on (meow-auto-yolo.js, patch 83-foreign-auto-yolo.js)
//   gptDefault           the model the `gpt` alias names: a model id (lower-cased), null = the first
//                        model on the account's list; an id that is not listed falls back at use
//   geminiDefault        the model the `gemini` alias names, by the same rule: null = the first
//                        Google model in the Antigravity list's order
// The router replaces self-routing: an old subagentSelfRouting true, with no routerMode saved
// yet, reads as shadow, so the router watches without acting until the user turns it on.
// Anything else in the file (an old build, a hand edit) reads as the default.
import { getGlobalConfig, resolveModelAlias } from "./services/api/cloud/cloud-provider-cache.js";
import { ROUTER_MODELS } from "./meow-router-client.js";
import { AUDIT_MODELS } from "./meow-router-quality.js";
import { SUBAGENT_PROVIDERS, foreignProviderOf } from "./meow-models.js";

export const MAX_MODELS = ["haiku", "sonnet", "opus", "fable"];
export const MAX_EFFORTS = ["low", "medium", "high", "xhigh"];
export const PROMPT_CHECKS = ["on", "warn", "off"];
export const ROUTER_MODES = ["off", "shadow", "on"];
export const ROUTER_TIMINGS = ["step", "points"];
export const FOREIGN_AUTO_MODE_CHOICES = ["yolo", "classifier"];
export const SUBAGENT_PROVIDER_CHOICES = ["default", "none", "openai", "google", "openai + google"];

const pick = (list, value, fallback) => (list.includes(value) ? value : fallback);
// a dollar budget: a finite number, zero or more
const budget = (value, fallback) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback);
const on = (value) => value !== false && value !== "off";
// a model the classifier may run on: one of the four aliases, or an id of that family
const CLAUDE_ID = /^claude-[a-z0-9.-]+$/;
// a model id as the account's list spells them, in lower case
const MODEL_ID = /^[a-z0-9][a-z0-9._-]*$/;
const modelId = (value) => {
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  return MODEL_ID.test(id) ? id : null;
};
const helperModel = (value, fallback) =>
  MAX_MODELS.includes(value) || (typeof value === "string" && CLAUDE_ID.test(value) && foreignProviderOf(value) === null) ? value : fallback;

// a list whose items are all known providers keeps them once each, in the known order; any other
// list is saved as none (ruling 135, m3: every array is a saved list, so a hand-edited one with an
// unknown item never reads as unset, which frees inheriting runs); anything else is unset (null)
const providerList = (value) => {
  if (!Array.isArray(value)) return null;
  return value.every((p) => SUBAGENT_PROVIDERS.includes(p)) ? SUBAGENT_PROVIDERS.filter((p) => value.includes(p)) : [];
};

// the /config choice for a saved list and back
export function subagentProvidersValue(choice) {
  if (choice === "none") return [];
  if (choice === "openai") return ["openai"];
  if (choice === "google") return ["google"];
  if (choice === "openai + google") return ["openai", "google"];
  return null;
}
export function subagentProvidersChoice(value) {
  const list = providerList(value);
  if (list === null) return "default";
  return list.length === 0 ? "none" : list.join(" + ");
}

// Pure: a raw global config object in, the typed settings out.
export function normalizeSubagentSettings(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  return {
    maxModel: pick(MAX_MODELS, c.subagentMaxModel, null),
    maxEffort: pick(MAX_EFFORTS, c.subagentMaxEffort, null),
    promptCheck: pick(PROMPT_CHECKS, c.subagentPromptCheck, "on"),
    routerMode: pick(ROUTER_MODES, c.routerMode, c.subagentSelfRouting === true ? "shadow" : "off"),
    routerModel: pick(Object.keys(ROUTER_MODELS), c.routerModel, "haiku-high"),
    routerTiming: pick(ROUTER_TIMINGS, c.routerTiming, "points"),
    routerRows: on(c.routerRows),
    routerBudget: budget(c.routerBudget, 20),
    routerAuditBudget: budget(c.routerAuditBudget, 5),
    routerAuditModel: pick(Object.keys(AUDIT_MODELS), c.routerAuditModel, "opus-medium"),
    subagentProviders: providerList(c.subagentProviders),
    foreignClassifierModel: helperModel(c.foreignClassifierModel, "haiku"),
    foreignAutoMode: pick(FOREIGN_AUTO_MODE_CHOICES, c.foreignAutoMode, "yolo"),
    gptDefault: modelId(c.gptDefault),
    geminiDefault: modelId(c.geminiDefault),
  };
}

export function readSubagentSettings() {
  return normalizeSubagentSettings(getGlobalConfig());
}

// The full model id a foreignClassifierModel value names: an alias through upstream's own alias
// resolver ("haiku" -> the current Haiku id), an id as it is.
export function classifierModelId(model) {
  return resolveModelAlias(model) ?? model;
}
