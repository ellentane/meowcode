// What upstream's model choice says about a registry id (patch 80): /model's validation, the
// /model picker's rows and /cost's price column. Pure: every answer is read from the registry and
// the sign-in state on each call, so nothing here outlives a refresh or a sign-out.
import { listedEntries, providerInfo, registryEntry, signedInAtStart, signedInNow, unlistedRefusal } from "./meow-models.js";

const DOT = " \u00b7 ";

// A registry id (or an alias) can be chosen when its provider is signed in now and the account's
// list holds it. The fake provider keeps no list: its models are its whole list. A refused id gets
// the provider fetch's own words (unlistedRefusal): with no list yet, that the list hasn't been
// fetched; with one, that the id is not on it. Asked only of a model foreignProviderOf owns.
export function foreignValidation(model) {
  const entry = registryEntry(model); // an alias gives its target, or its placeholder when it has none
  if (!signedInNow(entry.provider)) return { valid: false, error: providerInfo(entry.provider).signedOut };
  const refusal = unlistedRefusal(entry);
  if (refusal) return { valid: false, error: refusal.message };
  return { valid: true };
}

// One picker row per listed model of each provider that was signed in when the process started,
// in list order, leaving out an id some existing row already offers.
export function foreignPickerRows(existing) {
  const taken = new Set((existing ?? []).map((row) => (typeof row?.value === "string" ? row.value.trim().toLowerCase() : null)));
  const rows = [];
  for (const entry of listedEntries()) {
    if (!signedInAtStart(entry.provider) || taken.has(entry.id)) continue;
    const info = providerInfo(entry.provider);
    rows.push({ value: entry.id, label: `${entry.displayName}${DOT}${entry.planLabel}`, description: [info.planLine, info.manageUsageUrl].filter(Boolean).join(DOT) });
  }
  return rows;
}

// /cost's price column for a registry id: the plan pays, not the token price.
export function foreignCostLabel(model) {
  return `plan-billed, ${registryEntry(model).planLabel}`;
}
