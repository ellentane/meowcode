// The model and effort part of a local subagent's footer row ("Opus 5.5 ◐ medium"). The row
// passes the display name upstream's getModelName gave and the effort icon; this picks the
// name to show: an alias upstream has no name for ("sonnet" comes back as itself or as
// "unknown model") shows as the alias with its first letter capitalised. A registry id (a GPT
// model, the gpt alias) shows the registry's display name: upstream's getModelName may not know it.
import { registryEntry } from "./meow-models.js";

const UNKNOWN = "unknown model";

export function footerModelEffort({ model, effort, displayName, icon }) {
  if (typeof model !== "string" || model === "") return "";
  const foreign = registryEntry(model)?.displayName;
  const known = typeof displayName === "string" && displayName !== "" && displayName !== UNKNOWN && displayName !== model;
  const name = foreign ?? (known ? displayName : model.charAt(0).toUpperCase() + model.slice(1));
  return effort === undefined || effort === null || effort === "" ? name : `${name} ${icon} ${effort}`;
}

// A workflow agent's model text with its effort after it ("Haiku 5.5 ◉ xhigh"), for the rows that
// show workflow agents (they have no TaskRow of their own). No effort leaves the text as it is.
export function withEffort(text, effort, icon) {
  if (typeof effort !== "string" || effort === "") return text;
  return text ? `${text} ${icon} ${effort}` : `${icon} ${effort}`;
}

// The effort icon by level, as the main screen's getEffortIcon picks it, from upstream's glyphs
// (passed in: that function is private to its module).
export function effortIconOf(effort, { CIRCLE, LEFT_HALF_CIRCLE, BLACK_CIRCLE, FISHEYE }) {
  return { low: CIRCLE, medium: LEFT_HALF_CIRCLE, high: BLACK_CIRCLE, xhigh: FISHEYE }[effort] ?? BLACK_CIRCLE;
}
