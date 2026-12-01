// The registry of foreign models (no claude-* id): which ids belong to another provider, and
// everything the rest of the seam asks about them. foreignProviderOf is the one switch.
// Sources, in order of precedence per field: the account's model list, the docs facts
// (meow-models-facts.js), the hand-kept table (meow-models-hand.js), conservative defaults.
// Learned context windows live apart from the registry (providers/windows.json) and are
// applied on read. No network: this module only reads and writes that one small file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONSERVATIVE, FAKE_MODELS, HAND_KEPT, PROVIDERS } from "./meow-models-hand.js";
import { DOCS_FACTS } from "./meow-models-facts.js";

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
  });
}

function fromSources(id, provider, facts, listedRow, hand) {
  const base = CONSERVATIVE[provider];
  const modalities = Array.isArray(facts?.modalities) ? facts.modalities : null;
  return finishEntry(id, {
    provider,
    displayName: listedRow?.displayName ?? facts?.displayName ?? hand?.displayName ?? id,
    hasFacts: !!facts,
    contextWindow: listedRow?.contextWindow ?? Math.min(facts?.contextWindow ?? base.contextWindow, hand?.contextCap ?? Infinity),
    maxOutput: facts?.maxOutput ?? base.maxOutput,
    effortLevels: listedRow?.effortLevels ?? facts?.effortLevels ?? base.effortLevels,
    defaultEffort: listedRow?.defaultEffort ?? facts?.defaultEffort ?? base.defaultEffort,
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

// Pure. The ids owned are the docs facts', the listed ones and, when enabled, the fake's. A
// hand-kept row alone owns nothing. Learned windows are not applied here.
export function buildRegistry({ handKept, facts, listed, fakeEnabled }) {
  const owned = new Map(); // id -> { provider, listedRow }
  for (const [id, row] of Object.entries(facts ?? {})) if (CONSERVATIVE[row?.provider]) owned.set(id, { provider: row.provider });
  for (const provider of Object.keys(CONSERVATIVE)) {
    for (const row of listed?.[provider] ?? []) if (typeof row?.id === "string" && row.id) owned.set(row.id, { provider, listedRow: row });
  }
  const registry = new Map();
  for (const [id, { provider, listedRow }] of owned) registry.set(id, fromSources(id, provider, facts?.[id], listedRow, handKept?.[id]));
  if (fakeEnabled) for (const [id, fields] of Object.entries(FAKE_MODELS)) registry.set(id, finishEntry(id, fields));
  return registry;
}

let memo = null;
function registry() {
  if (!memo) memo = buildRegistry({ handKept: HAND_KEPT, facts: DOCS_FACTS, listed: {}, fakeEnabled: !!process.env.MEOWCODE_FAKE_PROVIDER });
  return memo;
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
  const entry = key === null ? undefined : registry().get(key);
  if (!entry) return null;
  const window = learnedWindows()[entry.id];
  return window === undefined ? entry : Object.freeze({ ...entry, contextWindow: window });
}

export function registryEntries(provider) {
  const ids = [...registry().keys()];
  return ids.map((id) => registryEntry(id)).filter((entry) => !provider || entry.provider === provider);
}

export const foreignProviderOf = (model) => registryEntry(model)?.provider ?? null;

// Whether a telemetry event's metadata names a registry id: any own top-level string value is an
// owned id (decision 8: no event naming one is logged). False at once while the registry is
// empty, which is every run without a provider, so the sink pays one size check per event.
export function isForeignTelemetry(metadata) {
  if (registry().size === 0 || !metadata || typeof metadata !== "object") return false;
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
// (resolveModelIdentity keeps the suffix). catalog.models is left alone.
export function addForeignEntries(index) {
  for (const entry of registryEntries()) {
    const catalog = catalogEntryFor(entry);
    for (const key of [entry.id, `${entry.id}[1m]`]) {
      index.entriesById.set(key, catalog);
      index.catalogIdByProviderId.set(key, entry.id);
    }
  }
  return index;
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

// Tests only: drop the memo and the learned map so env and file changes apply.
export function _resetRegistry() {
  memo = null;
  learned = null;
}
