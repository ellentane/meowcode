// The registry of foreign models (no claude-* id): which ids belong to another provider, and
// everything the rest of the seam asks about them. foreignProviderOf is the one switch.
// Sources, in order of precedence per field: the account's model list (the cached one, read once
// at start and again on reloadForeignList), the docs facts (meow-models-facts.js), the hand-kept
// table (meow-models-hand.js), conservative defaults.
// Learned context windows live apart from the registry (providers/windows.json) and are
// applied on read. No network: this module only reads and writes that one small file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONSERVATIVE, FAKE_MODELS, HAND_KEPT, PROVIDERS } from "./meow-models-hand.js";
import { DOCS_FACTS } from "./meow-models-facts.js";
import { isSignedIn, readStore } from "./meow-openai-auth.js";
import { readOpenAIStart } from "./meow-openai-models.js";

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
// Forks that stay off while the main model is foreign (they feed Claude-only side channels).
export const FOREIGN_FORKS_OFF = ["prompt_suggestion", "resume_cache_warm", "auto_dream", "away_summary"];

// "Fake-Sol", " fake-sol ", "fake-sol[1m]" and { model: "FAKE-SOL[1M]" } all give "fake-sol".
// Upstream passes either an id or its model-facts object; anything else has no key.
function keyOf(model) {
  const raw = typeof model === "string" ? model : model && typeof model === "object" && typeof model.model === "string" ? model.model : null;
  if (raw === null) return null;
  const key = raw.trim().toLowerCase();
  return key.endsWith("[1m]") ? key.slice(0, -4).trim() : key;
}

function freezeEntry(entry) {
  Object.freeze(entry.effortLevels);
  Object.freeze(entry.effortWire);
  if (entry.imageLimits) Object.freeze(entry.imageLimits);
  return Object.freeze(entry);
}

function finishEntry(id, fields) {
  return freezeEntry({
    id,
    ...fields,
    planLabel: PROVIDERS[fields.provider].plan,
    effortLevels: [...fields.effortLevels],
    effortWire: Object.fromEntries(fields.effortLevels.map((level) => [level, level])),
    imageLimits: fields.imageLimits ? { ...fields.imageLimits } : null,
    bytesPerToken: 4,
    listed: fields.listed === true,
  });
}

function fromSources(id, provider, facts, listedRow, hand) {
  const base = CONSERVATIVE[provider];
  const modalities = Array.isArray(facts?.modalities) ? facts.modalities : null;
  return finishEntry(id, {
    provider,
    displayName: listedRow?.displayName ?? facts?.displayName ?? hand?.displayName ?? id,
    hasFacts: !!facts,
    listed: !!listedRow,
    contextWindow: listedRow?.contextWindow ?? Math.min(facts?.contextWindow ?? base.contextWindow, hand?.contextCap ?? Infinity),
    maxOutput: facts?.maxOutput ?? base.maxOutput,
    effortLevels: listedRow?.effortLevels?.length ? listedRow.effortLevels : facts?.effortLevels ?? base.effortLevels,
    defaultEffort: listedRow?.effortLevels?.length ? listedRow.defaultEffort : facts?.defaultEffort ?? base.defaultEffort,
    effortForm: base.effortForm,
    effortPerRequest: base.effortPerRequest,
    imageInput: listedRow?.imageInput ?? (modalities ? modalities.includes("image") : base.imageInput),
    pdfInput: listedRow?.pdfInput ?? (modalities ? modalities.includes("pdf") : base.pdfInput),
    imageLimits: base.imageLimits,
    knowledgeCutoff: facts?.knowledgeCutoff ?? hand?.knowledgeCutoff ?? null,
    forcedToolChoice: base.forcedToolChoice,
    parallelToolCalls: listedRow?.parallelToolCalls ?? base.parallelToolCalls,
  });
}

// The registry owns no claude-* id, whatever a list or a facts row says: a provider's list can name
// such models (Antigravity's does), and owning one would route it away from the first-party route.
// Nor does it own one of upstream's alias names: a cache row named `opus` would shadow the alias.
const UPSTREAM_ALIASES = new Set(["opus", "sonnet", "haiku", "fable", "opusplan", "best"]);
const isRefusedKey = (key) => key.startsWith("claude") || UPSTREAM_ALIASES.has(key.trim());

// Pure. The ids owned are the docs facts', the listed ones and, when enabled, the fake's. A
// hand-kept row alone owns nothing. Every key is lower case, however the source spelled it: a
// mixed-case id from a list would otherwise reach the router as an id nobody owns. Learned
// windows are not applied here.
export function buildRegistry({ handKept, facts, listed, fakeEnabled }) {
  const lowered = (table) => new Map(Object.entries(table ?? {}).map(([id, row]) => [id.toLowerCase(), row]));
  const factsByKey = lowered(facts), handByKey = lowered(handKept);
  const owned = new Map(); // key -> { provider, listedRow }
  for (const [key, row] of factsByKey) if (CONSERVATIVE[row?.provider] && !isRefusedKey(key)) owned.set(key, { provider: row.provider });
  for (const provider of Object.keys(CONSERVATIVE)) {
    for (const row of listed?.[provider] ?? []) {
      // a key lookups can never reach (padded, or carrying [1m]) is refused too: registryEntry
      // reads every id through keyOf, and a row it cannot find would still be listed
      if (typeof row?.id !== "string" || !row.id || isRefusedKey(row.id.toLowerCase()) || keyOf(row.id) !== row.id.toLowerCase()) continue;
      owned.set(row.id.toLowerCase(), { provider, listedRow: row });
    }
  }
  const registry = new Map();
  for (const [key, { provider, listedRow }] of owned) registry.set(key, fromSources(key, provider, factsByKey.get(key), listedRow, handByKey.get(key)));
  if (fakeEnabled) for (const [id, fields] of Object.entries(FAKE_MODELS)) registry.set(id, finishEntry(id, fields));
  return registry;
}

// What the process saw of the OpenAI account when the registry was first used: whether it was
// signed in, and the active account's cached list. Frozen for the session; signedInAtStart reads
// it. The rows are what the registry owns until reloadForeignList replaces them.
let start = null;
let listedOpenAI = null;
const openaiStart = () => (start ??= readOpenAIStart());

let memo = null;
function registry() {
  if (!memo) {
    const listed = { openai: listedOpenAI ?? openaiStart().rows };
    memo = buildRegistry({ handKept: HAND_KEPT, facts: DOCS_FACTS, listed, fakeEnabled: !!process.env.MEOWCODE_FAKE_PROVIDER });
  }
  return memo;
}

// ---- aliases and the sign-in snapshot --------------------------------------------------------------

// An alias names a provider's default model; the provider owns the alias name itself.
export const FOREIGN_ALIASES = Object.freeze({ gpt: "openai" });
const aliasKey = (name) => {
  const key = typeof name === "string" ? keyOf(name) : null;
  return key !== null && Object.hasOwn(FOREIGN_ALIASES, key) ? key : null;
};
export const isForeignAlias = (name) => aliasKey(name) !== null;

// The reader of the user's settings (`{ gptDefault }`), installed by meow-provider-client.js; null
// uninstalls it (tests). It cannot be imported here: it lives in the built tree and reads the
// global config, which throws until upstream has allowed config reads.
let settingsReader = null;
export function setForeignSettingsReader(fn) {
  settingsReader = typeof fn === "function" ? fn : null;
}

// The ids of the provider's list, in the list's order, that the registry still owns.
function listedIds(provider) {
  const rows = provider === "openai" ? listedOpenAI ?? openaiStart().rows : [];
  const reg = registry();
  return rows.map((row) => row.id.toLowerCase()).filter((id) => reg.get(id)?.provider === provider);
}

// The alias's target: the setting when it names a listed id of the alias's provider, else the first
// listed one, else null. Frozen for the session once found (until a refresh drops it, below), but
// only by a call that could read the settings: no reader installed yet (patch 80's alias row can run first) or one that throws counts
// as "no setting" and is not remembered, and an empty list is not remembered either, so a list that
// arrives later still gives the alias a target.
const frozenTargets = new Map();
export function aliasTarget(name) {
  const key = aliasKey(name);
  if (key === null) return null;
  const provider = FOREIGN_ALIASES[key];
  // A found target stays for the session (the Agent enum and the guide are built from it) for as
  // long as the registry still owns it. A refresh that dropped it would leave an id nobody owns,
  // which upstream would send down the first-party route, so the freeze is lifted and the alias resolves
  // again from the current list: the setting if listed, else the first listed id, else null.
  if (frozenTargets.has(key)) {
    const frozen = frozenTargets.get(key);
    if (registry().get(frozen)?.provider === provider) return frozen;
    frozenTargets.delete(key);
  }
  let setting = null, read = false;
  if (settingsReader) {
    try {
      const value = settingsReader()?.[`${key}Default`];
      setting = typeof value === "string" ? value.trim().toLowerCase() : null;
      read = true;
    } catch {}
  }
  const ids = listedIds(provider);
  const target = setting !== null && ids.includes(setting) ? setting : ids[0] ?? null;
  if (read && target !== null) frozenTargets.set(key, target);
  return target;
}

// Whether the provider was signed in when the process started (frozen: it decides the aliases, the
// Agent enum and the guide), and whether it is now (read from the token file on every call).
export function signedInAtStart(provider) {
  if (provider === "fake") return true;
  return provider === "openai" ? openaiStart().signedIn : false;
}
export function signedInNow(provider) {
  if (provider === "fake") return true;
  return provider === "openai" ? isSignedIn(readStore()) : false;
}

// The placeholder for an alias with no listed target: conservative facts under the alias's name.
const placeholders = new Map();
function placeholderFor(key) {
  if (!placeholders.has(key)) {
    const provider = FOREIGN_ALIASES[key];
    placeholders.set(key, finishEntry(key, { ...CONSERVATIVE[provider], provider, displayName: key.toUpperCase(), hasFacts: false, knowledgeCutoff: null }));
  }
  return placeholders.get(key);
}

// Learned context windows: { [id]: tokens }, from providers/windows.json beside the sign-in
// files. Unreadable, unparsable or junk content gives no learned window, never an error.
let learned = null;
function windowsFilePath() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "providers", "windows.json");
}
const isWindow = (n) => typeof n === "number" && Number.isFinite(n) && n > 0;
function learnedWindows() {
  if (learned) return learned;
  learned = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(windowsFilePath(), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [id, limit] of Object.entries(parsed)) if (isWindow(limit)) learned[id] = Math.floor(limit);
    }
  } catch {}
  return learned;
}

export function registryEntry(model) {
  const key = keyOf(model);
  const alias = aliasKey(key);
  const entry = key === null ? undefined : alias !== null ? (registry().get(aliasTarget(alias)) ?? placeholderFor(alias)) : registry().get(key);
  if (!entry) return null;
  const window = learnedWindows()[entry.id];
  return window === undefined ? entry : Object.freeze({ ...entry, contextWindow: window });
}

export function registryEntries(provider) {
  const ids = [...registry().keys()];
  return ids.map((id) => registryEntry(id)).filter((entry) => !provider || entry.provider === provider);
}

// The listed entries the registry owns, provider by provider, each in its list's order (docs facts
// come first in the registry's own order, so registryEntries cannot give it).
export function listedEntries(provider) {
  const providers = provider ? [provider] : Object.keys(CONSERVATIVE);
  return providers.flatMap((p) => listedIds(p).map((id) => registryEntry(id)));
}

// An alias name is owned by its provider whether or not it has a target, and without reading the
// settings: this is asked of every model string upstream handles.
export function foreignProviderOf(model) {
  const alias = aliasKey(keyOf(model));
  return alias !== null ? FOREIGN_ALIASES[alias] : registryEntry(model)?.provider ?? null;
}

// Whether a telemetry event's metadata names a registry id or an alias: any own top-level string
// value is an owned id (decision 8: no event naming one is logged).
export function isForeignTelemetry(metadata) {
  if (!metadata || typeof metadata !== "object") return false;
  for (const value of Object.values(metadata)) if (typeof value === "string" && foreignProviderOf(value)) return true;
  return false;
}

export function providerInfo(provider) {
  const info = PROVIDERS[provider];
  if (!info) throw new Error(`meow-models: unknown provider ${String(provider)}`);
  return info;
}

export function contextWindowOf(model) {
  return registryEntry(model)?.contextWindow ?? null;
}

// Remember the limit a provider reported on an overflow. In memory first, so it applies at
// once; then the file, atomically. A failed write is swallowed: the session still has it.
export function learnContextWindow(model, limit) {
  const key = keyOf(model);
  if (!key || !isWindow(limit)) return;
  const windows = learnedWindows();
  windows[key] = Math.floor(limit);
  const file = windowsFilePath();
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(windows));
    fs.renameSync(temp, file);
  } catch {
    try {
      fs.unlinkSync(temp);
    } catch {}
  }
}

// The entry in upstream's catalog shape (the baked model catalog's rows).
export function catalogEntryFor(entry) {
  const window = learnedWindows()[entry.id] ?? entry.contextWindow;
  const capabilities = ["effort", "adaptive_thinking"];
  if (entry.effortLevels.includes("xhigh")) capabilities.push("xhigh_effort");
  if (entry.effortLevels.includes("max")) capabilities.push("max_effort");
  const catalog = {
    id: entry.id,
    family: "other",
    display_name: entry.displayName,
    provider_ids: { first_party: entry.id },
    context: { window, maximum_window: window },
    max_output_tokens: { default: entry.maxOutput, upper: entry.maxOutput },
    pricing: { input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, web_search: 0 },
    capabilities,
    default_effort: entry.defaultEffort,
  };
  if (entry.knowledgeCutoff !== null) catalog.knowledge_cutoff = entry.knowledgeCutoff;
  if (entry.imageLimits) catalog.image_limits = { ...entry.imageLimits };
  return catalog;
}

// Register every entry in upstream's catalog index under its id and its [1m] form
// (resolveModelIdentity keeps the suffix). catalog.models is left alone. Upstream builds the index
// once per process, so the newest one is remembered with what was put into it: when the account's
// list changes, reloadForeignList takes those entries out and registers the new ones. A key the
// index already holds is never overwritten, and a key is removed only while it still holds the
// entry this module stored: a catalog row that is not ours is left as it is.
let catalogIndex = null;
const catalogKeys = new Map(); // key -> the catalog entry stored under it
export function addForeignEntries(index) {
  if (catalogIndex === index) {
    for (const [key, catalog] of catalogKeys) {
      if (index.entriesById.get(key) !== catalog) continue;
      index.entriesById.delete(key);
      index.catalogIdByProviderId.delete(key);
    }
  }
  catalogIndex = index;
  catalogKeys.clear();
  for (const entry of registryEntries()) {
    const catalog = catalogEntryFor(entry);
    for (const key of [entry.id, `${entry.id}[1m]`]) {
      if (index.entriesById.has(key) || index.catalogIdByProviderId.has(key)) continue;
      index.entriesById.set(key, catalog);
      index.catalogIdByProviderId.set(key, entry.id);
      catalogKeys.set(key, catalog);
    }
  }
  return index;
}

// The account's list changed (a refresh wrote the cache, or the account did): own the ids the
// cached list now holds, and bring upstream's catalog index, if it is built, up to date so a new id
// has its capabilities, its window and no "unrecognized model" warning. The sign-in snapshot stays
// as it was at start, and so do alias targets already found.
export function reloadForeignList() {
  openaiStart(); // take the sign-in snapshot first: a reload caused by a login must not be what start saw
  listedOpenAI = readOpenAIStart().rows;
  memo = null;
  if (catalogIndex) addForeignEntries(catalogIndex);
}

// What each Claude-only capability check answers for a foreign model (the guard table).
const ANSWERS = {
  midConversationSystem: () => false,
  contextWindow: (entry) => entry.contextWindow,
  toolSearchModel: () => false,
  toolSearch: () => false,
  interleavedThinking: () => false,
  rejectsDisabledThinking: () => false,
  maxEffort: (entry) => entry.effortLevels.includes("max"),
  xhighEffort: (entry) => entry.effortLevels.includes("xhigh"),
  structuredOutputs: () => false,
  contextManagement: () => false,
  promptCaching: () => false,
  pdf: (entry) => entry.pdfInput,
  bytesPerToken: (entry) => entry.bytesPerToken,
  costUsd: () => 0,
  betas: () => [], // a fresh array: callers push onto it
};

export function foreignAnswer(key, model) {
  if (!Object.hasOwn(ANSWERS, key)) throw new Error(`meow-models: no foreign answer for ${String(key)}`);
  const entry = registryEntry(model);
  if (!entry) throw new Error(`meow-models: ${String(key)} asked for a model the registry does not own`);
  return ANSWERS[key](entry);
}

// Whether `read()` (an upstream model getter) gives a registry id. A getter that throws gives no:
// the caller then keeps its own answer, as it would without the question.
export function readsForeignModel(read) {
  let model;
  try {
    model = read();
  } catch {
    return false;
  }
  return foreignProviderOf(model) !== null;
}

export function foreignForkOff(forkLabel, model) {
  return FOREIGN_FORKS_OFF.includes(forkLabel) && foreignProviderOf(model) !== null;
}

// Tests only: drop the memo, the learned map, the alias targets and the start snapshot so env and
// file changes apply. The catalog index is upstream's and is kept; the next addForeignEntries or
// reloadForeignList brings it up to date.
export function _resetRegistry() {
  memo = null;
  learned = null;
  start = null;
  listedOpenAI = null;
  frozenTargets.clear();
}
