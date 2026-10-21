// The subagent settings: four /config entries (patch 57-subagent-config.js) saved in the global
// config, read back here for the rest of the subagent controls.
//   subagentMaxModel     haiku | sonnet | opus | fable, null = no cap
//   subagentMaxEffort    low | medium | high | xhigh, null = no cap ("max" is not a cap)
//   subagentPromptCheck  "on" | "warn" | "off"
//   subagentSelfRouting  true | false
// Anything else in the file (an old build, a hand edit) reads as the default.
import { getGlobalConfig } from "./services/api/cloud/cloud-provider-cache.js";

export const MAX_MODELS = ["haiku", "sonnet", "opus", "fable"];
export const MAX_EFFORTS = ["low", "medium", "high", "xhigh"];
export const PROMPT_CHECKS = ["on", "warn", "off"];

const pick = (list, value, fallback) => (list.includes(value) ? value : fallback);

// Pure: a raw global config object in, the typed settings out.
export function normalizeSubagentSettings(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  return {
    maxModel: pick(MAX_MODELS, c.subagentMaxModel, null),
    maxEffort: pick(MAX_EFFORTS, c.subagentMaxEffort, null),
    promptCheck: pick(PROMPT_CHECKS, c.subagentPromptCheck, "on"),
    selfRouting: c.subagentSelfRouting === true,
  };
}

export function readSubagentSettings() {
  return normalizeSubagentSettings(getGlobalConfig());
}
