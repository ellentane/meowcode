// The registry of foreign models (no claude-* id): which ids belong to another provider, and
// everything the rest of the seam asks about them. foreignProviderOf is the one switch.
// Sources, in order of precedence per field: the account's model list (the cached one, read once
// at start and again on reloadForeignList), the docs facts (meow-models-facts.js), the hand-kept
// table (meow-models-hand.js), conservative defaults. The ownership ledger (providers/owned.json,
// below) owns, unlisted, every id a provider's list ever gave, whatever the account.
// Ownership never shrinks (ruling 68): an id the registry has owned stays owned for the process,
// with the entry it was first built with, and an id a list drops is owned unlisted (the model
// cache keeps it as dropped, so a restart owns it too). `gpt` and every `gpt-*` id are OpenAI's,
// and `gemini` and every `gemini-*` id Google's, whether listed or not: no other provider serves
// one. The provider fetch refuses an unlisted id.
// Learned context windows live apart from the registry (providers/windows.json) and are
// applied on read. No network: this module only reads and writes those two small files.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONSERVATIVE, FAKE_MODELS, HAND_KEPT, PLAN_CONTEXT_CAP, PROVIDERS } from "./meow-models-hand.js";
import { DOCS_FACTS } from "./meow-models-facts.js";
import { fsyncDir, isSignedIn, providersDir, readStore } from "./meow-openai-auth.js";
import { readOpenAIStart } from "./meow-openai-models.js";
import { readLink } from "./meow-gemini-auth.js";
import { readGoogleCache } from "./meow-gemini-models.js";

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

// A docs facts field that is null or [] says nothing: the next source gives it.
const given = (v) => (v == null || (Array.isArray(v) && v.length === 0) ? undefined : v);

function fromSources(id, provider, facts, listedRow, hand, listed = !!listedRow) {
  const base = CONSERVATIVE[provider];
  const f = facts ? Object.fromEntries(Object.entries(facts).map(([k, v]) => [k, given(v)])) : undefined;
  const modalities = Array.isArray(f?.modalities) ? f.modalities : null;
  return finishEntry(id, {
    provider,
    displayName: listedRow?.displayName ?? f?.displayName ?? hand?.displayName ?? id,
    hasFacts: !!facts,
    listed,
    contextWindow: listedRow?.contextWindow ?? Math.min(f?.contextWindow ?? base.contextWindow, hand?.contextCap ?? PLAN_CONTEXT_CAP[provider] ?? Infinity),
    maxOutput: listedRow?.maxOutput ?? f?.maxOutput ?? base.maxOutput,
    effortLevels: listedRow?.effortLevels?.length ? listedRow.effortLevels : f?.effortLevels ?? base.effortLevels,
    defaultEffort: listedRow?.effortLevels?.length ? listedRow.defaultEffort : f?.defaultEffort ?? base.defaultEffort,
    effortForm: base.effortForm,
    effortPerRequest: base.effortPerRequest,
    imageInput: listedRow?.imageInput ?? (modalities ? modalities.includes("image") : base.imageInput),
    // a provider's PDF input rides on its image input (OpenAI's does), so either kind gives it
    pdfInput: listedRow?.pdfInput ?? (modalities ? modalities.includes("pdf") || modalities.includes("image") : base.pdfInput),
    // audio and video Read returns to a Gemini model (meow-gemini-media.js): the list's word where
    // it states one (Antigravity's states video, not audio), else the docs page's input kinds
    audioInput: listedRow?.audioInput ?? (modalities ? modalities.includes("audio") : base.audioInput),
    videoInput: listedRow?.videoInput ?? (modalities ? modalities.includes("video") : base.videoInput),
    imageLimits: base.imageLimits,
    knowledgeCutoff: f?.knowledgeCutoff ?? hand?.knowledgeCutoff ?? null,
    forcedToolChoice: base.forcedToolChoice,
    parallelToolCalls: listedRow?.parallelToolCalls ?? base.parallelToolCalls,
  });
}

// The registry owns no claude-* id, whatever a list or a facts row says: a provider's list can name
// such models (Antigravity's does), and owning one would route it away from the first-party route.
// Nor does it own one of upstream's alias names: a cache row named `opus` would shadow the alias.
const UPSTREAM_ALIASES = new Set(["opus", "sonnet", "haiku", "fable", "opusplan", "best"]);
const isRefusedKey = (key) => key.startsWith("claude") || UPSTREAM_ALIASES.has(key.trim());
// A key any source may own (docs facts, lists, the ledger: one rule): not refused, and one lookups
// can reach (registryEntry reads every id through keyOf, so a padded key or one carrying [1m]
// could never be found, yet would be listed).
const isUsableKey = (key) => typeof key === "string" && key !== "" && !isRefusedKey(key) && keyOf(key) === key;
const isProvider = (provider) => typeof provider === "string" && Object.hasOwn(CONSERVATIVE, provider);

// Pure. The ids owned are the docs facts', the listed ones, the unlisted ones (rows a list dropped:
// owned, with their last known fields, but not listed), the ledger's ({ id: provider }, unlisted,
// owned only when no other source owns the id) and, when enabled, the fake's. A hand-kept row
// alone owns nothing. Every key is lower case, however the source spelled it: a mixed-case id
// from a list would otherwise reach the router as an id nobody owns. Learned windows are not
// applied here.
export function buildRegistry({ handKept, facts, listed, unlisted, ledger, fakeEnabled }) {
  const lowered = (table) => new Map(Object.entries(table ?? {}).map(([id, row]) => [id.toLowerCase(), row]));
  const factsByKey = lowered(facts), handByKey = lowered(handKept);
  const owned = new Map(); // key -> { provider, listedRow, isListed }
  for (const [key, row] of factsByKey) if (isProvider(row?.provider) && isUsableKey(key)) owned.set(key, { provider: row.provider });
  for (const provider of Object.keys(CONSERVATIVE)) {
    for (const [rows, isListed] of [[listed?.[provider], true], [unlisted?.[provider], false]]) {
      for (const row of rows ?? []) {
        if (typeof row?.id !== "string" || !isUsableKey(row.id.toLowerCase())) continue;
        if (!isListed && owned.get(row.id.toLowerCase())?.listedRow) continue; // a listed row wins
        owned.set(row.id.toLowerCase(), { provider, listedRow: row, isListed });
      }
    }
  }
  for (const [id, provider] of Object.entries(ledger ?? {})) {
    const key = id.toLowerCase();
    if (isProvider(provider) && isUsableKey(key) && !owned.has(key)) owned.set(key, { provider });
  }
  const registry = new Map();
  for (const [key, { provider, listedRow, isListed }] of owned) {
    registry.set(key, fromSources(key, provider, factsByKey.get(key), listedRow, handByKey.get(key), !!listedRow && isListed));
  }
  if (fakeEnabled) for (const [id, fields] of Object.entries(FAKE_MODELS)) registry.set(id, finishEntry(id, fields));
  return registry;
}

// Each provider's cached list, { rows, dropped }: OpenAI's for the active account, Google's from
// models-google.json. Never throws.
function readLists(openai = readOpenAIStart()) {
  const google = readGoogleCache();
  return {
    openai: { rows: openai.rows, dropped: openai.dropped ?? [] },
    google: { rows: google?.rows ?? [], dropped: google?.dropped ?? [] },
  };
}

// What the process saw when the registry was first used: whether each provider was signed in
// (OpenAI's token file, Google's link record), and each provider's cached list. Frozen for the
// session; signedInAtStart reads it. The lists are the lists until reloadForeignList reads the
// caches again.
let start = null;
let cachedLists = null; // the lists read by the last reloadForeignList
function readStart() {
  const openai = readOpenAIStart();
  return { signedIn: { openai: openai.signedIn, google: readLink() !== null }, lists: readLists(openai) };
}
const startSnapshot = () => (start ??= readStart());
const lists = () => cachedLists ?? startSnapshot().lists;

// Every entry the registry has owned in this process, as it was first built: a later list changes
// only whether it is listed, never its fields, so a reload never changes the request an in-use
// model sends (its effort, its parallel tool calls) and never costs a cache miss. An entry never
// listed yet was never sent (the fetch refuses an unlisted id), so the first list that lists it
// gives its fields: a docs-facts entry built before any list takes the account's levels and window.
const everOwned = new Map();
const withListed = (entry, listed) => (entry.listed === listed ? entry : freezeEntry({ ...entry, listed }));

let memo = null;
function registry() {
  if (!memo) {
    const byProvider = Object.entries(lists());
    const ledger = readOwnedLedger();
    const built = buildRegistry({
      handKept: HAND_KEPT, facts: DOCS_FACTS, ledger, fakeEnabled: !!process.env.MEOWCODE_FAKE_PROVIDER,
      listed: Object.fromEntries(byProvider.map(([provider, { rows }]) => [provider, rows])),
      unlisted: Object.fromEntries(byProvider.map(([provider, { dropped }]) => [provider, dropped])),
    });
    recordListOwned(built, Object.fromEntries(byProvider.map(([provider, { rows, dropped }]) => [provider, [...rows, ...dropped]])), ledger);
    memo = new Map();
    for (const [key, entry] of built) {
      let kept = everOwned.get(key);
      if (kept && !kept.listed && entry.listed) kept = undefined; // never listed until now
      if (!kept) everOwned.set(key, entry);
      memo.set(key, kept ? withListed(kept, entry.listed) : entry);
    }
    for (const [key, kept] of everOwned) if (!memo.has(key)) memo.set(key, withListed(kept, false));
  }
  return memo;
}

// An id no list or facts row names, owned by the provider its prefix names: conservative, unlisted.
const PREFIX_OWNERS = [["gpt-", "openai"], ["gemini-", "google"]];
const strays = new Map();
function strayEntry(key) {
  const owner = PREFIX_OWNERS.find(([prefix]) => key.startsWith(prefix))?.[1];
  if (!owner || isRefusedKey(key)) return undefined;
  if (!strays.has(key)) strays.set(key, fromSources(key, owner, undefined, null, Object.hasOwn(HAND_KEPT, key) ? HAND_KEPT[key] : undefined, false));
  return strays.get(key);
}

// ---- aliases and the sign-in snapshot --------------------------------------------------------------

// An alias names a provider's default model; the provider owns the alias name itself. Each alias
// reads its own setting, `<alias>Default` (gptDefault, geminiDefault).
export const FOREIGN_ALIASES = Object.freeze({ gpt: "openai", gemini: "google" });
// What an alias with no target shows as its model's name.
const ALIAS_NAMES = Object.freeze({ gpt: "GPT", gemini: "Gemini" });
const aliasKey = (name) => {
  const key = typeof name === "string" ? keyOf(name) : null;
  return key !== null && Object.hasOwn(FOREIGN_ALIASES, key) ? key : null;
};
export const isForeignAlias = (name) => aliasKey(name) !== null;

// The reader of the user's settings (`{ gptDefault?, geminiDefault? }`), installed by meow-provider-client.js; null
// uninstalls it (tests). It cannot be imported here: it lives in the built tree and reads the
// global config, which throws until upstream has allowed config reads.
let settingsReader = null;
export function setForeignSettingsReader(fn) {
  settingsReader = typeof fn === "function" ? fn : null;
}

// The debug log (logDebug), installed by meow-provider-client.js for the same reason; null
// uninstalls it (tests).
let foreignLog = () => {};
export function setForeignLog(fn) {
  foreignLog = typeof fn === "function" ? fn : () => {};
}

// The ids of the provider's list, in the list's order, that the registry owns and lists.
function listedIds(provider) {
  const rows = Object.hasOwn(lists(), provider) ? lists()[provider].rows : [];
  const reg = registry();
  return rows.map((row) => row.id.toLowerCase()).filter((id) => reg.get(id)?.provider === provider && reg.get(id).listed);
}

// Whether the provider has a model list this process can use: one listed id at least.
export const hasForeignList = (provider) => listedIds(provider).length > 0;

// Why the provider fetch refuses an entry ({ code, message }), or null when it may be sent: an id the list does not
// hold is never sent (a GPT conversation never reaches another route, and a request the plan
// refuses wastes nothing). The fake keeps no list. With no list at all (none fetched yet, or the
// gpt alias with no target) the answer says so instead, and names the command that fetches it
// (fetchCommand: plain /gemini models only shows the cache).
export function unlistedRefusal(entry) {
  if (!entry || entry.listed || entry.provider === "fake") return null;
  const info = providerInfo(entry.provider);
  if (!hasForeignList(entry.provider)) return { code: "no_model_list", message: `${info.name} is unavailable right now: the ${info.listName} model list hasn't been fetched yet; run ${info.fetchCommand}` };
  return { code: "not_listed", message: notListedText(entry) };
}
export const notListedText = (entry) => `${entry.id} is not on your ${entry.planLabel}'s model list; ${providerInfo(entry.provider).modelsCommand} shows the models you can use.`;

// The alias's target: the setting when it names a listed id of the alias's provider, else the first
// listed one, else null. Frozen for the process once found, but only by a call that could read the
// settings: no reader installed yet (patch 80's alias row can run first) or one that throws counts
// as "no setting" and is not remembered, and an empty list is not remembered either, so a list that
// arrives later still gives the alias a target. This is the one holder of the target: callers ask
// on every use and never keep the string.
// A found target stays for the rest of the process (the Agent enum and the guide are built from
// it) even when a refresh drops it from the list: ownership never shrinks, so it is still the
// provider's, now unlisted, and the fetch and /model refuse it as they refuse any unlisted id.
// The alias never moves to another model mid-session: that would be a silent model switch and an
// uncached re-send of the whole history. A new process resolves it afresh.
const frozenTargets = new Map();
export function aliasTarget(name) {
  const key = aliasKey(name);
  if (key === null) return null;
  const provider = FOREIGN_ALIASES[key];
  if (frozenTargets.has(key)) return frozenTargets.get(key);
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
// Agent enum and the guide), and whether it is now (read on every call: OpenAI's token file,
// Google's link record).
export function signedInAtStart(provider) {
  if (provider === "fake") return true;
  return startSnapshot().signedIn[provider] === true;
}
export function signedInNow(provider) {
  if (provider === "fake") return true;
  if (provider === "openai") return isSignedIn(readStore());
  if (provider === "google") return readLink() !== null;
  return false;
}

// The providers a subagent may run on. The saved list when there is one, else OpenAI when it was
// signed in at start, else none; the fake joins while MEOWCODE_FAKE_PROVIDER is set.
export const SUBAGENT_PROVIDERS = ["openai", "google"];
export function effectiveSubagentProviders(settings, { signedInAtStart: signedIn = signedInAtStart } = {}) {
  const list = subagentProvidersSaved(settings) ? [...settings.subagentProviders] : signedIn("openai") ? ["openai"] : [];
  if (process.env.MEOWCODE_FAKE_PROVIDER) list.push("fake");
  return list;
}
// Whether the owner saved a list (ruling 133): the setting is an array, [] ("none") included. Unset
// (null, the default) is the default list above, which holds back what a subagent is offered and
// may choose, but not a run that inherits its parent's model (meow-subagent-guide.js refusalOf).
export const subagentProvidersSaved = (settings) => Array.isArray(settings?.subagentProviders);

// The placeholder for an alias with no listed target: conservative facts under the alias's name.
const placeholders = new Map();
function placeholderFor(key) {
  if (!placeholders.has(key)) {
    const provider = FOREIGN_ALIASES[key];
    placeholders.set(key, finishEntry(key, { ...CONSERVATIVE[provider], provider, displayName: ALIAS_NAMES[key] ?? key, hasFacts: false, knowledgeCutoff: null }));
  }
  return placeholders.get(key);
}

// ---- the ownership ledger --------------------------------------------------------------------------

// providers/owned.json: { version: 1, owned: { "<id>": "<provider>" } }, every id a provider's list
// has given the registry, for any account. Read at each build as an unlisted source, so an id once
// listed stays its provider's after the model cache is lost, corrupted or replaced by another
// account's (/openai login --new): the fetch refuses it until a list holds it again, and it never
// reaches the first-party route. Only list rows are written (listed or dropped), every provider's;
// docs facts and the gpt-* and gemini-* prefixes own their ids anyway. Entries pass buildRegistry's
// refusals, like list rows.
const LEDGER_VERSION = 1;
export const ownedLedgerFile = () => path.join(providersDir(), "owned.json");
const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// The ledger file as it is on disk: { state: "missing" } (no file), { state: "valid", owned } (a
// version 1 file; `owned` exactly as written, entries this code would refuse included) or
// { state: "other", why } (unreadable, not JSON, another version, another shape). Never throws.
function readLedgerFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    return e?.code === "ENOENT" ? { state: "missing" } : { state: "other", why: String(e?.code ?? e?.message ?? e).slice(0, 60) };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { state: "other", why: "not JSON" };
  }
  if (!isPlainObject(raw) || raw.version !== LEDGER_VERSION || !isPlainObject(raw.owned)) return { state: "other", why: `not a version ${LEDGER_VERSION} ledger` };
  return { state: "valid", owned: raw.owned };
}

// The ledger's { id: provider } pairs with a string provider, or {} when the file is missing or
// not a version 1 ledger this code can read. Never throws.
export function readOwnedLedger(file = ownedLedgerFile()) {
  const read = readLedgerFile(file);
  return read.state === "valid" ? Object.fromEntries(Object.entries(read.owned).filter(([, provider]) => typeof provider === "string")) : {};
}

// Owner-only, atomic and durable, as the token file: a temp file in the same directory, fsync,
// rename, then an fsync of the directory.
function writeOwnedLedger(owned, file = ownedLedgerFile()) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (dir === providersDir()) fs.chmodSync(dir, 0o700);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeSync(fd, `${JSON.stringify({ version: LEDGER_VERSION, owned }, null, 2)}\n`);
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
  fsyncDir(dir);
}

// The ledger follows the lists: every id the build owns from a provider's list rows (listed, or
// dropped from an earlier list of the same account) is recorded for that provider, added when the
// ledger lacks it and corrected when the ledger gives it to another provider (a list row wins in
// buildRegistry too, and a wrong owner kept would route the id wrongly once the cache is gone).
// `ledger` is the file as
// the build read it; when it already agrees, nothing is read or written. Otherwise the file is
// read again and the changes merged into it as it is now, raw: an entry another process wrote meanwhile, or one this code
// cannot interpret (a refused id, a provider it does not know), is kept. Only a missing file or a
// valid version 1 one is written: anything else (unreadable, not JSON, a newer version) is left as
// it is, never replaced by what this process knows, and logged once. A failure is logged, never
// thrown: the ids are tried again at the next build, and the model cache still owns them.
let ledgerSkipLogged = false;
function recordListOwned(built, lists, ledger) {
  const wanted = [];
  for (const [provider, rows] of Object.entries(lists)) {
    for (const row of rows) {
      const key = typeof row?.id === "string" ? row.id.toLowerCase() : null;
      if (key !== null && built.get(key)?.provider === provider) wanted.push([key, provider]);
    }
  }
  const changes = (owned) => wanted.filter(([key, provider]) => !Object.hasOwn(owned, key) || owned[key] !== provider);
  if (!changes(ledger).length) return;
  try {
    const read = readLedgerFile(ownedLedgerFile());
    if (read.state === "other") {
      if (!ledgerSkipLogged) foreignLog(`[meow-provider] the model ownership ledger was left as it is (${read.why})`);
      ledgerSkipLogged = true;
      return;
    }
    const owned = read.state === "valid" ? read.owned : {};
    const todo = changes(owned);
    if (todo.length) writeOwnedLedger({ ...owned, ...Object.fromEntries(todo) });
  } catch (e) {
    try { foreignLog(`[meow-provider] the model ownership ledger was not written (${String(e?.code ?? e?.message ?? e).slice(0, 120)})`); } catch {}
  }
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
  const entry = key === null ? undefined : alias !== null ? (registry().get(aliasTarget(alias)) ?? placeholderFor(alias)) : registry().get(key) ?? strayEntry(key);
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

// An account's list changed (a refresh wrote a cache, a login or logout did, or the account did):
// read every provider's cached list again, list the ids they now hold, own the new ones, keep every
// id already owned (unlisted when its list dropped it, with the fields it was first built with),
// and bring upstream's catalog index, if it is built, up to date so a new id has its capabilities,
// its window and no "unrecognized model" warning. Called after every write of either list. The
// sign-in snapshot stays as it was at start, and so does an alias target already found, listed or
// not (aliasTarget).
export function reloadForeignList() {
  startSnapshot(); // take the sign-in snapshot first: a reload caused by a login must not be what start saw
  cachedLists = readLists();
  memo = null;
  strays.clear();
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

// Tests only: drop the memo, the learned map, the alias targets, the ids ever owned, the start
// snapshot and the ledger's skip note so env and file changes apply. The catalog index is
// upstream's and is kept; the next addForeignEntries or reloadForeignList brings it up to date.
export function _resetRegistry() {
  memo = null;
  learned = null;
  start = null;
  cachedLists = null;
  everOwned.clear();
  strays.clear();
  frozenTargets.clear();
  ledgerSkipLogged = false;
}
