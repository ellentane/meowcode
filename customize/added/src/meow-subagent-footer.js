// The model and effort part of a local subagent's footer row ("Opus 5.5 ◐ medium"). The row
// passes the display name upstream's getModelName gave and the effort icon; this picks the
// name to show: an alias upstream has no name for ("sonnet" comes back as itself or as
// "unknown model") shows as the alias with its first letter capitalised.
const UNKNOWN = "unknown model";

export function footerModelEffort({ model, effort, displayName, icon }) {
  if (typeof model !== "string" || model === "") return "";
  const known = typeof displayName === "string" && displayName !== "" && displayName !== UNKNOWN && displayName !== model;
  const name = known ? displayName : model.charAt(0).toUpperCase() + model.slice(1);
  return effort === undefined || effort === null || effort === "" ? name : `${name} ${icon} ${effort}`;
}
