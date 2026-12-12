// The Antigravity account's model list (spec section 5): fetchAvailableModels parsed into the
// registry's rows, and its cache file. No registry state lives here, and nothing is imported from
// meow-models.js, which imports this module: it reads the cache at start and again when told the
// list changed (reloadForeignList).
//
// The cache file, <config dir>/providers/models-google.json:
//   { version: 1, fetchedAt: <epoch ms>, rows: [GoogleListedRow], dropped?: [GoogleListedRow] }
// GoogleListedRow = { id, displayName, contextWindow?, maxOutput?, effortLevels, defaultEffort,
//                     imageInput, pdfInput, videoInput?, audioInput? }
// `dropped` holds the rows an earlier list had and a later one left out, as they last were: the
// registry still owns those ids, unlisted, so a restart never hands one to another route.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fetchAvailableModels } from "./meow-gemini-api.js";
import { fsyncDir, providersDir } from "./meow-provider-errors.js";

// Google's level suffixes that are upstream effort levels, in upstream's order (a local copy:
// this module imports nothing from meow-models.js).
export const SUFFIX_LEVELS = Object.freeze(["low", "medium", "high", "xhigh"]);
export const LIST_MAX_AGE_MS = 3600000;
const CACHE_VERSION = 1;
const GOOGLE = "MODEL_PROVIDER_GOOGLE";

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v) => typeof v === "number" && Number.isInteger(v) && v > 0;
// The wire id is the registry id plus a suffix, so an id the registry would change (case, padding)
// could never be sent back as Google spelled it: such a key is not taken.
const isCanonicalId = (id) => typeof id === "string" && id !== "" && id === id.trim().toLowerCase();
const inLevelOrder = (levels) => SUFFIX_LEVELS.filter((level) => levels.includes(level));
const fallbackDefault = (levels) => (levels.includes("high") ? "high" : levels[levels.length - 1]);

// agy's order: the first group of the first sort, as suffixed ids.
function sortIds(body) {
  const ids = body.agentModelSorts?.[0]?.groups?.[0]?.modelIds;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
}

// One group as a row, or null. A group is offered when its rows `<id>-<suffix>` exist for at least
// one of its levels that upstream knows, and every one of them is Google's: the other vendors'
// groups Antigravity lists, and the models with no level suffix, are not.
function groupRow(id, group, models, sorted) {
  if (!isCanonicalId(id) || !isObject(group) || !Array.isArray(group.supportedThinkingLevels)) return null;
  const named = group.supportedThinkingLevels.map((l) => (isObject(l) ? l.thinkingSuffix : null));
  const levels = inLevelOrder(named).filter((level) => isObject(models[`${id}-${level}`]));
  if (!levels.length) return null;
  const rows = levels.map((level) => models[`${id}-${level}`]);
  if (!rows.every((r) => r.modelProvider === GOOGLE)) return null;
  const smallest = (field) => (rows.every((r) => isCount(r[field])) ? Math.min(...rows.map((r) => r[field])) : undefined);
  const first = sorted.find((s) => levels.some((level) => s === `${id}-${level}`));
  const imageInput = rows.every((r) => r.supportsImages === true);
  const row = { id, displayName: typeof group.displayName === "string" && group.displayName.trim() ? group.displayName : id };
  const contextWindow = smallest("maxTokens"), maxOutput = smallest("maxOutputTokens");
  if (contextWindow !== undefined) row.contextWindow = contextWindow;
  if (maxOutput !== undefined) row.maxOutput = maxOutput;
  row.effortLevels = levels;
  row.defaultEffort = first ? first.slice(id.length + 1) : fallbackDefault(levels);
  row.imageInput = imageInput;
  // PDF input rides on image input (controller ruling 9)
  row.pdfInput = imageInput || rows.every((r) => isObject(r.supportedMimeTypes) && r.supportedMimeTypes["application/pdf"] === true);
  // Video and audio input only where the list states it (supportsVideo, or a mime type of the
  // kind); a row that states nothing leaves it to the docs facts (meow-models.js).
  const videoInput = mediaStated(rows, "supportsVideo", "video/"), audioInput = mediaStated(rows, "supportsAudio", "audio/");
  if (videoInput !== undefined) row.videoInput = videoInput;
  if (audioInput !== undefined) row.audioInput = audioInput;
  return row;
}

// What every one of a group's rows states about a media kind: its boolean `flag` when all have one,
// else true when all list a mime type starting `prefix`, else undefined (not stated).
function mediaStated(rows, flag, prefix) {
  if (rows.every((r) => typeof r[flag] === "boolean")) return rows.every((r) => r[flag] === true);
  const listsKind = (r) => isObject(r.supportedMimeTypes) && Object.keys(r.supportedMimeTypes).some((type) => type.startsWith(prefix) && r.supportedMimeTypes[type] === true);
  return rows.every(listsKind) ? true : undefined;
}

// A fetchAvailableModels body as the registry's rows: in agy's order (the first appearance of one
// of a group's suffixed ids in the sort), then the groups the sort leaves out, by key. Anything
// malformed gives [], never a throw.
export function googleListedRows(body) {
  if (!isObject(body) || !isObject(body.groupedModels) || !isObject(body.models)) return [];
  const sorted = sortIds(body);
  const rows = [];
  for (const [id, group] of Object.entries(body.groupedModels)) {
    const row = groupRow(id, group, body.models, sorted);
    if (row) rows.push(row);
  }
  const rank = (row) => {
    const at = sorted.findIndex((s) => row.effortLevels.some((level) => s === `${row.id}-${level}`));
    return at === -1 ? Infinity : at;
  };
  const byKey = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return rows.map((row) => [rank(row), row]).sort(([ra, a], [rb, b]) => (ra !== rb ? (ra < rb ? -1 : 1) : byKey(a, b))).map(([, row]) => row);
}

// The group keys a list body has that googleListedRows leaves out for their spelling (not lower
// case, or padded), in the body's order: a row Google may mean to offer, so a refresh logs them.
export function refusedGroupKeys(body) {
  if (!isObject(body) || !isObject(body.groupedModels)) return [];
  return Object.keys(body.groupedModels).filter((id) => !isCanonicalId(id));
}

const REFUSED_SHOWN = 10;
const KEY_SHOWN = 80;

// ---- the cache -----------------------------------------------------------------------------------

export const googleListFile = () => path.join(providersDir(), "models-google.json");

// A cached row, checked again on read: the file may have been edited by hand. A row with no level
// upstream knows cannot be sent (every Google id goes out suffixed) and is left out.
function cleanRow(raw) {
  if (!isObject(raw) || !isCanonicalId(raw.id)) return null;
  const levels = Array.isArray(raw.effortLevels) ? inLevelOrder(raw.effortLevels) : [];
  if (!levels.length) return null;
  const row = { id: raw.id, displayName: typeof raw.displayName === "string" && raw.displayName.trim() ? raw.displayName : raw.id };
  if (isCount(raw.contextWindow)) row.contextWindow = raw.contextWindow;
  if (isCount(raw.maxOutput)) row.maxOutput = raw.maxOutput;
  row.effortLevels = levels;
  row.defaultEffort = levels.includes(raw.defaultEffort) ? raw.defaultEffort : fallbackDefault(levels);
  row.imageInput = raw.imageInput === true;
  row.pdfInput = raw.pdfInput === true;
  if (typeof raw.videoInput === "boolean") row.videoInput = raw.videoInput;
  if (typeof raw.audioInput === "boolean") row.audioInput = raw.audioInput;
  return row;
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

// The cache, or null when there is none (no file, unreadable, not JSON, another version):
// { fetchedAt, rows, dropped }, where an id is in one of the two lists only. Never throws.
export function readGoogleCache(file = googleListFile()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isObject(raw) || raw.version !== CACHE_VERSION || typeof raw.fetchedAt !== "number" || !Number.isFinite(raw.fetchedAt) || raw.fetchedAt < 0 || !Array.isArray(raw.rows)) return null;
    const rows = cleanRows(raw.rows);
    return { fetchedAt: Math.floor(raw.fetchedAt), rows, dropped: cleanRows(raw.dropped, rows) };
  } catch {
    return null;
  }
}

// The cached rows, [] on any error.
export const readGoogleList = () => readGoogleCache()?.rows ?? [];

// Owner-only, atomic and durable, as the link record: a 0600 temp file beside the cache, fsync,
// rename, then an fsync of the directory. Every id the cache had, listed or dropped, that `rows`
// leaves out is kept as dropped, as it last was: ownership of an id never shrinks.
export function writeGoogleList(rows, now, { file = googleListFile() } = {}) {
  if (typeof now !== "number" || !Number.isFinite(now)) throw new TypeError("writeGoogleList: now is epoch ms");
  const before = readGoogleCache(file);
  const listed = cleanRows(rows);
  const dropped = cleanRows([...(before?.rows ?? []), ...(before?.dropped ?? [])], listed);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (dir === providersDir()) fs.chmodSync(dir, 0o700);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeSync(fd, `${JSON.stringify({ version: CACHE_VERSION, fetchedAt: Math.floor(now), rows: listed, ...(dropped.length ? { dropped } : {}) }, null, 2)}\n`);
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

export function removeGoogleList() {
  fs.rmSync(googleListFile(), { force: true });
}

// How old the cached list is at `now`, or null when there is none.
export function googleListAgeMs(now) {
  const cached = readGoogleCache();
  return cached ? now - cached.fetchedAt : null;
}

// Fetches the list and writes the cache; true when it wrote one. A list younger than
// LIST_MAX_AGE_MS is kept unless `force`. A fetch that parses to no rows never replaces a cache
// that has rows. A failed call rejects (CodeAssistError) and leaves the cache as it was. The
// caller reloads the registry (reloadForeignList) after a write. `log` gets one line naming the
// group keys left out for their spelling, when there are any (never the token).
export async function refreshGoogleList({ token, project, transport, now, force = false, log }) {
  const age = googleListAgeMs(now);
  // a cache stamped in the future (a clock set back) counts as stale, or it would block refreshes
  if (!force && age !== null && age >= 0 && age < LIST_MAX_AGE_MS) return false;
  const body = await fetchAvailableModels(token, project, transport ? { transport } : {});
  const refused = refusedGroupKeys(body);
  if (refused.length && typeof log === "function") {
    const shown = refused.slice(0, REFUSED_SHOWN).map((key) => JSON.stringify(key.slice(0, KEY_SHOWN))).join(", ");
    const more = refused.length > REFUSED_SHOWN ? `, and ${refused.length - REFUSED_SHOWN} more` : "";
    try { log(`[meow-provider] google: the model list had ${refused.length} group key${refused.length === 1 ? "" : "s"} not in lower case, left out: ${shown}${more}`); } catch {}
  }
  const rows = googleListedRows(body);
  if (!rows.length && readGoogleList().length) return false;
  writeGoogleList(rows, now);
  return true;
}
