// The ChatGPT account's model list (spec sections 4 and 5): GET <api base>/models, its parse into
// the registry's rows, and the on-disk cache keyed by account. No registry state lives here;
// meow-models.js reads the cache once at start and again when told the list changed.
//
// The cache file, <config dir>/providers/openai-models.json:
//   { version: 1, accounts: { <issued client id>: { fetchedAt: <Unix seconds>, rows: [ListedRow],
//                                                   dropped?: [ListedRow] } } }
// ListedRow = { id, displayName, contextWindow?, effortLevels?, defaultEffort?, parallelToolCalls?,
//               imageInput, pdfInput, description? } with the id in lower case.
// `dropped` holds the rows an earlier list had and a later one left out, as they last were: the
// registry still owns those ids, unlisted, so a restart never hands one to the first-party route.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EFFORT_LEVELS } from "./meow-models.js";
import { activeRecord, isSignedIn, providersDir, readStore } from "./meow-openai-auth.js";
import { apiBase } from "./meow-openai-wire.js";

export const MODELS_FILE_NAME = "openai-models.json";
export const MODEL_LIST_MAX_AGE_S = 3600;
const CACHE_VERSION = 1;

export const modelsFile = () => path.join(providersDir(), MODELS_FILE_NAME);

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v) => typeof v === "number" && Number.isInteger(v) && v > 0;

// The levels a list names, kept to upstream's five, in the list's order and without repeats. An
// entry is a { effort } object (the Codex catalog) or a bare string.
function levelsOf(value) {
  const out = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const level = typeof item === "string" ? item : isObject(item) && typeof item.effort === "string" ? item.effort : null;
      if (level !== null && EFFORT_LEVELS.includes(level) && !out.includes(level)) out.push(level);
    }
  }
  return out;
}

// One row from the fields a list or a cache gives, or null when it has no usable id. A row with no
// usable level leaves effortLevels and defaultEffort out, so the registry falls back to the docs
// facts and then to its conservative levels. PDF input equals image input: the list names no file
// modality, yet live test #18 sent input_file to a model whose list says text and image (ruling 9).
function makeRow({ id, displayName, contextWindow, levels, defaultLevel, parallel, image, description }) {
  const key = typeof id === "string" ? id.trim().toLowerCase() : "";
  if (!key) return null;
  const row = { id: key, displayName: typeof displayName === "string" && displayName.trim() ? displayName : key };
  if (isCount(contextWindow)) row.contextWindow = contextWindow;
  if (levels.length) {
    row.effortLevels = levels;
    row.defaultEffort = levels.includes(defaultLevel) ? defaultLevel : levels.includes("medium") ? "medium" : levels[0];
  }
  if (typeof parallel === "boolean") row.parallelToolCalls = parallel;
  row.imageInput = image === true;
  row.pdfInput = image === true;
  if (typeof description === "string" && description) row.description = description;
  return row;
}

// A /v1/models body as the registry's rows: the visibility "list" entries that have a string slug,
// in the list's order. Anything malformed gives [], never a throw.
export function parseModelList(json) {
  const models = isObject(json) && Array.isArray(json.models) ? json.models : [];
  const rows = [];
  for (const m of models) {
    if (!isObject(m) || m.visibility !== "list" || typeof m.slug !== "string") continue;
    const row = makeRow({
      id: m.slug, displayName: m.display_name, contextWindow: m.context_window, levels: levelsOf(m.supported_reasoning_levels),
      defaultLevel: m.default_reasoning_level, parallel: m.supports_parallel_tool_calls,
      image: Array.isArray(m.input_modalities) && m.input_modalities.includes("image"), description: m.description,
    });
    if (row && !rows.some((r) => r.id === row.id)) rows.push(row);
  }
  return rows;
}

// A cached row, checked again on read: the file may have been edited by hand.
function cleanRow(raw) {
  if (!isObject(raw)) return null;
  return makeRow({
    id: raw.id, displayName: raw.displayName, contextWindow: raw.contextWindow, levels: levelsOf(raw.effortLevels),
    defaultLevel: raw.defaultEffort, parallel: raw.parallelToolCalls, image: raw.imageInput === true, description: raw.description,
  });
}

// Sends the token and nothing else. A non-2xx or a body that is not JSON rejects; a body that is
// JSON but holds no models gives [] (the caller never lets that replace a list that has some).
export async function fetchModelList({ token, fetchImpl = fetch }) {
  const res = await fetchImpl(`${apiBase()}/models`, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" } });
  if (!res.ok) throw new Error(`model list: HTTP ${res.status}`);
  return parseModelList(await res.json());
}

// ---- the cache -----------------------------------------------------------------------------------

function readCacheFile(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return isObject(raw) && raw.version === CACHE_VERSION && isObject(raw.accounts) ? raw : null;
  } catch {
    return null;
  }
}

// Clean rows, without repeats, leaving out any id `taken` already holds.
function cleanRows(raws, taken = []) {
  const rows = [];
  for (const raw of Array.isArray(raws) ? raws : []) {
    const row = cleanRow(raw);
    if (row && !rows.some((r) => r.id === row.id) && !taken.some((r) => r.id === row.id)) rows.push(row);
  }
  return rows;
}

// The account's cached list, or null when there is none (no file, unreadable, another version, an
// account the file does not hold): { fetchedAt, rows, dropped }, where an id is in one of the two
// lists only. Never throws.
export function readModelCache(clientId, file = modelsFile()) {
  if (typeof clientId !== "string" || !clientId) return null;
  const entry = readCacheFile(file)?.accounts[clientId];
  if (!isObject(entry) || typeof entry.fetchedAt !== "number" || !Number.isFinite(entry.fetchedAt) || entry.fetchedAt < 0 || !Array.isArray(entry.rows)) return null;
  const rows = cleanRows(entry.rows);
  return { fetchedAt: Math.floor(entry.fetchedAt), rows, dropped: cleanRows(entry.dropped, rows) };
}

// Owner-only and atomic, with the token file's rule: a temp file in the same directory, fsync,
// rename. The other accounts' lists are kept; a file that cannot be read is replaced. Every id the
// account's cached list had, listed or dropped, that `rows` leaves out is kept as dropped, as it
// last was: ownership of an id never shrinks.
export function writeModelCache(clientId, rows, { nowS, file = modelsFile() }) {
  if (typeof clientId !== "string" || !clientId) throw new TypeError("writeModelCache: no client id");
  if (typeof nowS !== "number" || !Number.isFinite(nowS)) throw new TypeError("writeModelCache: nowS is Unix seconds");
  const accounts = { ...(readCacheFile(file)?.accounts ?? {}) };
  const before = readModelCache(clientId, file);
  const listed = cleanRows(rows);
  const dropped = cleanRows([...(before?.rows ?? []), ...(before?.dropped ?? [])], listed);
  accounts[clientId] = { fetchedAt: Math.floor(nowS), rows: listed, ...(dropped.length ? { dropped } : {}) };
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (dir === providersDir()) fs.chmodSync(dir, 0o700);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeSync(fd, `${JSON.stringify({ version: CACHE_VERSION, accounts }, null, 2)}\n`);
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

// What the registry takes at start: whether the active account is signed in, its issued client id,
// and its cached rows, listed and dropped, signed in or not (a signed-out start-up still owns the
// ids). Never throws.
export function readOpenAIStart() {
  try {
    const store = readStore();
    const clientId = activeRecord(store) ? store.active_client_id : null;
    const cached = clientId ? readModelCache(clientId) : null;
    return { signedIn: isSignedIn(store), clientId, rows: cached?.rows ?? [], dropped: cached?.dropped ?? [] };
  } catch {
    return { signedIn: false, clientId: null, rows: [], dropped: [] };
  }
}
