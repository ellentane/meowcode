// OpenAI sign-in with ChatGPT: the token file (this part), later the sign-in, the refresh and
// the sign-out. Pure: it imports nothing from the build, so its tests run from customize/ directly.
//
// The token file, <config dir>/providers/openai.json (spec section 9), is version 2:
//   { version: 2, ext_agent_host_id, host_id_created_at, active_client_id, pending,
//     accounts: { <issued client id>: { issuer, subject, email, client_id, ext_agent_host_id, id_token,
//       access_token, refresh_token, token_type, expires_in, expires_at, earliest_refresh_at, scopes,
//       plan_usage_enabled, saved_at, previous_client_ids, login_checks } } }
// with expires_at and earliest_refresh_at in Unix seconds. The live test wrote version 1: accounts
// keyed by subject, active_subject, and expires_at in milliseconds. readStore reads either, and
// upgradeStoreFile rewrites a v1 file once.
//
// Every write happens inside the file lock, on a store re-read inside that lock: a store read
// outside it and written back could put a spent refresh token over a rotated one and sign the
// owner out.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const STORE_VERSION = 2;
const FILE_NAME = "openai.json";

export const providersDir = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "providers");
export const tokenFile = () => path.join(providersDir(), FILE_NAME);

// proper-lockfile's options for every lock taken on the token file (spec section 10). It only
// logs when a lock is compromised, as every upstream caller does: its default throws from a timer.
export const LOCK_OPTIONS = { realpath: false, stale: 30000, retries: { retries: 20, factor: 1, minTimeout: 500, maxTimeout: 500 }, onCompromised: () => {} };

// ---- units ---------------------------------------------------------------------------------------

// Unix seconds from a stored timestamp, judged per value: a number over 1e12 is milliseconds, an ISO
// string is parsed, anything else is null.
export function epochSeconds(v) {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 0) return null;
    return Math.floor(v > 1e12 ? v / 1000 : v);
  }
  if (typeof v === "string" && /\D/.test(v)) {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
  }
  return null;
}

// ---- migration -----------------------------------------------------------------------------------

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v) => (typeof v === "string" && v ? v : null);

function normalRecord(r) {
  return { ...r, expires_at: epochSeconds(r.expires_at), earliest_refresh_at: epochSeconds(r.earliest_refresh_at) };
}

// A store of version 1 or 2 as version 2, or null for anything else. Pure: the input is not changed.
// v1 accounts are re-keyed by client_id (a record without one is dropped); when two subjects share a
// client id the active subject's record wins, else the later saved_at. v1's top-level keys other than
// the host fields and `pending` are dropped; a v2 store keeps what it has. Timestamps become seconds.
export function migrateStore(raw) {
  if (!isObject(raw)) return null;
  if (raw.version === 2) {
    const { accounts, ...rest } = raw;
    const kept = {};
    if (isObject(accounts)) for (const [id, r] of Object.entries(accounts)) if (isObject(r)) kept[id] = normalRecord(r);
    return { ...rest, version: 2, ext_agent_host_id: text(raw.ext_agent_host_id), host_id_created_at: text(raw.host_id_created_at),
      active_client_id: text(raw.active_client_id), pending: raw.pending ?? null, accounts: kept };
  }
  if (raw.version !== 1) return null;
  const active = text(raw.active_subject);
  const wins = (next, nextActive, held, heldActive) => {
    if (nextActive !== heldActive) return nextActive;
    const a = Date.parse(next.saved_at), b = Date.parse(held.saved_at);
    return (Number.isNaN(a) ? -Infinity : a) > (Number.isNaN(b) ? -Infinity : b);
  };
  const accounts = {}, isActive = {};
  let activeClient = null;
  if (isObject(raw.accounts)) {
    for (const [key, r] of Object.entries(raw.accounts)) {
      const clientId = isObject(r) ? text(r.client_id) : null;
      if (!clientId) continue;
      const mine = active !== null && (key === active || r.subject === active);
      if (!(clientId in accounts) || wins(r, mine, accounts[clientId], isActive[clientId])) { accounts[clientId] = r; isActive[clientId] = mine; }
    }
    for (const id of Object.keys(accounts)) if (isActive[id]) activeClient = id;
    for (const id of Object.keys(accounts)) accounts[id] = normalRecord(accounts[id]);
  }
  return { version: 2, ext_agent_host_id: text(raw.ext_agent_host_id), host_id_created_at: text(raw.host_id_created_at),
    active_client_id: activeClient, pending: raw.pending ?? null, accounts };
}

// ---- reading and writing -------------------------------------------------------------------------

// The store as version 2 with seconds, or null when the file is missing, unreadable, not JSON, or a
// version this code does not know. Never throws, and never writes: a v1 file is read as v2 in memory.
export function readStore(file = tokenFile()) {
  try { return migrateStore(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { return null; }
}

// The directory is 0700 (an existing providers/ is chmodded); other directories are only created.
function ensureDir(file) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (dir === providersDir()) fs.chmodSync(dir, 0o700);
}

// Atomic and owner-only: a temp file in the same directory, fsync, rename. Callers hold the lock and
// pass a store they re-read under it. A store that is not v1 or v2 is refused, so nothing but a
// clean v2 with seconds reaches the disk.
export function writeStore(store, file = tokenFile()) {
  const clean = migrateStore(store);
  if (!clean) throw new TypeError("writeStore: not a token store");
  ensureDir(file);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeSync(fd, `${JSON.stringify(clean, null, 2)}\n`);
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

// The one place a lock on the token file is taken: it creates the directory first, because
// proper-lockfile makes <file>.lock with a plain mkdir and a first sign-in has no providers/ yet.
export async function withFileLock(lock, file, fn) {
  ensureDir(file);
  const release = await lock(file, LOCK_OPTIONS);
  try { return await fn(); } finally { await release(); }
}

// Rewrites a v1 file as v2, once. Under the lock only when the file is v1 on disk, and it re-reads
// there (another process may have upgraded or rotated the tokens meanwhile). Never refreshes
// anything, and never writes a file it cannot read.
// "upgraded", "current" (already v2), "absent", or "unreadable" (bad JSON or an unknown version).
export async function upgradeStoreFile({ file = tokenFile(), lock } = {}) {
  const look = () => {
    let raw;
    try { raw = fs.readFileSync(file, "utf8"); } catch (e) { return e.code === "ENOENT" ? "absent" : "unreadable"; }
    try { const v = JSON.parse(raw)?.version; return v === 1 ? "v1" : v === 2 && migrateStore(JSON.parse(raw)) ? "current" : "unreadable"; } catch { return "unreadable"; }
  };
  if (look() !== "v1") return look();
  return withFileLock(lock, file, () => {
    const now = look();
    if (now !== "v1") return now;
    writeStore(readStore(file), file);
    return "upgraded";
  });
}

// ---- the store's questions -----------------------------------------------------------------------

export function activeRecord(store) {
  const r = store?.accounts?.[store.active_client_id];
  return isObject(r) ? r : null;
}

// Signed in: the active record has a refresh token and its plan usage is on.
export function isSignedIn(store) {
  const r = activeRecord(store);
  return !!r && typeof r.refresh_token === "string" && r.refresh_token !== "" && r.plan_usage_enabled === true;
}

// The host id is made once per install and kept (spec section 9); `store` may be null (no file yet).
export function ensureHostId(store, { now, uuid }) {
  const base = store ?? { version: 2, ext_agent_host_id: null, host_id_created_at: null, active_client_id: null, pending: null, accounts: {} };
  if (text(base.ext_agent_host_id)) return base;
  return { ...base, ext_agent_host_id: `urn:uuid:${uuid()}`, host_id_created_at: new Date(now()).toISOString() };
}
