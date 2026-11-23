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
// The router replaces self-routing: an old subagentSelfRouting true, with no routerMode saved
// yet, reads as shadow, so the router watches without acting until the user turns it on.
// Anything else in the file (an old build, a hand edit) reads as the default.
import { getGlobalConfig } from "./services/api/cloud/cloud-provider-cache.js";
import { ROUTER_MODELS } from "./meow-router-client.js";
import { AUDIT_MODELS } from "./meow-router-quality.js";

export const MAX_MODELS = ["haiku", "sonnet", "opus", "fable"];
export const MAX_EFFORTS = ["low", "medium", "high", "xhigh"];
export const PROMPT_CHECKS = ["on", "warn", "off"];
export const ROUTER_MODES = ["off", "shadow", "on"];
export const ROUTER_TIMINGS = ["step", "points"];

const pick = (list, value, fallback) => (list.includes(value) ? value : fallback);
// a dollar budget: a finite number, zero or more
const budget = (value, fallback) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback);
const on = (value) => value !== false && value !== "off";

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
  };
}

export function readSubagentSettings() {
  return normalizeSubagentSettings(getGlobalConfig());
}
