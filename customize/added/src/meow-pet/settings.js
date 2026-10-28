// The cat's setting: the /config row "Cat" (patch 57) saves `meowCat` in the global config as
// off | calm | adaptive | lively; anything else reads as adaptive. MEOWCODE_CAT=off turns it off
// for one run whatever the config says.
import { getGlobalConfig } from "../services/api/cloud/cloud-provider-cache.js";

export const CAT_MODES = ["off", "calm", "adaptive", "lively"];

export function catMode(env = process.env, globalConfig) {
  if (env?.MEOWCODE_CAT === "off") return "off";
  const v = globalConfig && typeof globalConfig === "object" ? globalConfig.meowCat : undefined;
  return CAT_MODES.includes(v) ? v : "adaptive";
}

// The /config row's value: the saved setting, whatever MEOWCODE_CAT says for this run.
export function readCatSetting() {
  let config = null;
  try {
    config = getGlobalConfig();
  } catch {}
  return catMode({}, config);
}

export function readCatMode(env = process.env) {
  let config = null;
  try {
    config = getGlobalConfig();
  } catch {}
  return catMode(env, config);
}
