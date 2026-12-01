// OpenAI sign-in with ChatGPT: the token file, the sign-in (SIWC), later the refresh and the
// sign-out. Pure: it imports nothing from the build, so its tests run from customize/ directly.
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
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { reloadForeignList, signedInAtStart } from "./meow-models.js";
import { fetchModelList, writeModelCache } from "./meow-openai-models.js";
import { loopbackOverride } from "./meow-openai-wire.js";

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

// ---- sign in with ChatGPT (spec section 9) -------------------------------------------------------
//
// beginLogin registers this install through dynamic_agent_client the first time (or with `fresh`,
// /openai login --new), and otherwise re-authorizes the saved client. Order: discovery; the host id
// written under the lock; the loopback listener on 127.0.0.1; then the caller opens the URL. The
// callback must carry this attempt's state; a new registration's issued client id is saved as
// `pending` at once, so a failed exchange never costs a second registration. The exchange's ID
// token must pass all five checks against OpenAI's JWKS, the plan scope must be granted, and a
// client that already has a record must come back as the same subject; only then is a record
// written. Nothing here logs a token, a code, the verifier, the state or the nonce.

export const AUTH_BASE = "https://auth.openai.com";
export const authBase = () => loopbackOverride(process.env.MEOWCODE_OPENAI_AUTH_BASE, AUTH_BASE);
export const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const RESOURCE = "https://api.openai.com/v1";
export const DYNAMIC_CLIENT = "dynamic_agent_client";
export const AGENT_NAME = "Meowcode";
export const LOGIN_TIMEOUT_MS = 600000;

const CALLBACK_PATH = "/auth/callback";
const DEFAULT_PORT = 1455;
const ID_TOKEN_SKEW_S = 120;
const DEFAULT_EXPIRES_IN_S = 3600;
const MODEL_LIST_WAIT_MS = 30000;
const DISCOVERY_WAIT_MS = 30000;
const CALLBACK_PAGE = "<!doctype html><title>Meowcode</title><p>Sign-in received. You can close this tab and return to Meowcode.</p>";
const ID_TOKEN_CHECKS = ["signature", "issuer", "audience", "expiry", "nonce"];

const REASON = {
  cancelled: "The sign-in was cancelled.",
  timeout: "No sign-in arrived within 10 minutes.",
  state: "The browser returned a different sign-in attempt.",
  noCode: "The browser returned a sign-in without a code.",
  noClient: "OpenAI didn't issue a client id for this install.",
  otherClient: "OpenAI returned a different client id for this sign-in.",
  noPlan: "ChatGPT plan usage isn't enabled for this sign-in (the chatgpt.tokens.use.direct scope was not granted).",
  otherAccount: "This is a different ChatGPT account from the one this registration belongs to; run /openai login --new to add it.",
};
const failure = (reason) => ({ ok: false, reason });

// Text from the browser or a server, safe to show: no control characters, bounded.
const shown = (v, max = 200) => String(v).replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, max);

// An issued client id becomes a key of `accounts`: plain characters, never an Object.prototype name.
const validClientId = (id) => typeof id === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(id) && id !== DYNAMIC_CLIENT && !(id in Object.prototype);

function sameSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function listNames(names) {
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// ---- discovery -----------------------------------------------------------------------------------

async function getJson(fetchImpl, url, what) {
  // A time limit: beginLogin has no cancel() until discovery is done, and a GET is safe to drop.
  const res = await fetchImpl(url, { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(DISCOVERY_WAIT_MS) });
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status}`);
  return res.json();
}

// An endpoint named by discovery: https, or on the auth base's own origin (a loopback test base).
function endpointOf(value, base, name) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`openid discovery: ${name} is not a URL`); }
  if (url.protocol !== "https:" && url.origin !== new URL(base).origin) throw new Error(`openid discovery: ${name} is not https`);
  return String(value);
}

async function loadDiscovery(base, fetchImpl) {
  const d = await getJson(fetchImpl, `${base}/.well-known/openid-configuration`, "openid discovery");
  if (!isObject(d) || d.issuer !== base) throw new Error("openid discovery: the issuer is not the auth base");
  const jwks = await getJson(fetchImpl, endpointOf(d.jwks_uri, base, "jwks_uri"), "openid jwks");
  if (!isObject(jwks) || !Array.isArray(jwks.keys)) throw new Error("openid jwks: no key list");
  return {
    issuer: d.issuer,
    authorization_endpoint: endpointOf(d.authorization_endpoint, base, "authorization_endpoint"),
    token_endpoint: endpointOf(d.token_endpoint, base, "token_endpoint"),
    revocation_endpoint: d.revocation_endpoint == null ? null : endpointOf(d.revocation_endpoint, base, "revocation_endpoint"),
    jwks,
  };
}

// Discovery and the JWKS for the current auth base. A success is kept for the process; a failure
// is not, so one network blip doesn't disable sign-in or refresh until a restart. `fresh` drops a
// kept one first (an ID token signed with a key the kept JWKS doesn't have: OpenAI rotated keys).
const discovered = new Map(); // auth base -> Promise
export function discover({ fetchImpl = fetch, fresh = false } = {}) {
  const base = authBase();
  if (fresh) discovered.delete(base);
  if (!discovered.has(base)) {
    const pending = loadDiscovery(base, fetchImpl);
    discovered.set(base, pending);
    pending.catch(() => { if (discovered.get(base) === pending) discovered.delete(base); });
  }
  return discovered.get(base);
}

// ---- the authorize URL and the ID token ------------------------------------------------------------

export function buildAuthorizeUrl(endpoint, { clientId, redirectUri, state, nonce, challenge, hostId, idTokenHint, loginHint }) {
  const q = new URLSearchParams();
  q.set("response_type", "code");
  q.set("client_id", clientId);
  q.set("redirect_uri", redirectUri);
  q.set("scope", SCOPES);
  q.set("resource", RESOURCE);
  q.set("state", state);
  q.set("nonce", nonce);
  q.set("code_challenge", challenge);
  q.set("code_challenge_method", "S256");
  q.set("ext_agent_host_id", hostId);
  if (clientId === DYNAMIC_CLIENT) q.set("agent_name_hint", AGENT_NAME); // a new registration only
  if (idTokenHint) q.set("id_token_hint", idTokenHint);
  if (loginHint) q.set("login_hint", loginHint);
  return `${endpoint}?${q.toString()}`;
}

function decodeJwt(token) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!isObject(header) || !isObject(payload)) return null;
    return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2], "base64url") };
  } catch {
    return null;
  }
}

const knowsKid = (jwks, kid) => Array.isArray(jwks?.keys) && jwks.keys.some((k) => isObject(k) && k.kid === kid);

// RS256 only, with the JWKS key the header's kid names. Anything else (alg none, HS256, an unknown
// kid, a key for another use) is a failed signature, never a throw.
async function rs256Valid(jwt, jwks) {
  if (jwt.header.alg !== "RS256" || typeof jwt.header.kid !== "string") return false;
  const jwk = (Array.isArray(jwks?.keys) ? jwks.keys : []).find((k) => isObject(k) && k.kid === jwt.header.kid);
  if (!jwk || jwk.kty !== "RSA" || (jwk.alg !== undefined && jwk.alg !== "RS256") || (jwk.use !== undefined && jwk.use !== "sig")) return false;
  try {
    const subtle = crypto.webcrypto.subtle;
    const key = await subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await subtle.verify("RSASSA-PKCS1-v1_5", key, jwt.signature, new TextEncoder().encode(jwt.signingInput));
  } catch {
    return false;
  }
}

// The ID token checks of spec section 9: the signature against the JWKS, the issuer, the audience
// (the issued client id; with several audiences an azp, when present, must be it too), the expiry
// (120 s of clock skew) and the nonce. `now` is milliseconds. Never throws.
export async function verifyIdToken(idToken, { jwks, issuer, clientId, nonce, now = Date.now() } = {}) {
  const checks = { signature: false, issuer: false, audience: false, expiry: false, nonce: false };
  const jwt = decodeJwt(idToken);
  if (!jwt) return { ok: false, checks, payload: null };
  const p = jwt.payload;
  checks.signature = await rs256Valid(jwt, jwks);
  checks.issuer = typeof issuer === "string" && issuer !== "" && p.iss === issuer;
  const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
  checks.audience = typeof clientId === "string" && clientId !== "" && aud.includes(clientId) && (aud.length === 1 || p.azp === undefined || p.azp === clientId);
  checks.expiry = typeof p.exp === "number" && Number.isFinite(p.exp) && p.exp * 1000 > now - ID_TOKEN_SKEW_S * 1000;
  checks.nonce = typeof nonce === "string" && nonce !== "" && p.nonce === nonce;
  return { ok: Object.values(checks).every(Boolean), checks, payload: p };
}

// ---- the store under the lock --------------------------------------------------------------------

// The store for a write, read under the lock. A file that exists but is not a store this code can
// read (a version 3 file from a later build, a hand-edit typo, a half-written file) is renamed aside
// in the same directory and logged, never overwritten; then there is no store. A file that cannot
// be read at all (permissions, I/O) throws: moving a good file aside would cost a new registration.
function readForWrite(file, { now, log }) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  let store = null;
  try { store = migrateStore(JSON.parse(raw)); } catch {}
  if (store) return store;
  const stamp = new Date(now()).toISOString().replace(/:/g, "-");
  let aside = `${file}.unreadable-${stamp}`;
  for (let n = 1; fs.existsSync(aside); n++) aside = `${file}.unreadable-${stamp}-${n}`;
  fs.renameSync(file, aside);
  log(`openai sign-in: the token file was not readable; moved it aside as ${path.basename(aside)}`);
  return null;
}

// A store re-read under the lock, or, when the file went away meanwhile, an empty one that keeps the
// host id this attempt sent.
function storeOrEmpty(store, host) {
  return store ?? { version: 2, ext_agent_host_id: host.ext_agent_host_id, host_id_created_at: host.host_id_created_at, active_client_id: null, pending: null, accounts: {} };
}

// ---- the loopback listener -------------------------------------------------------------------------

// A plain answer that never echoes the request. Never throws.
function answer(res, status, body) {
  try {
    if (!res.headersSent) res.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store", connection: "close" });
    res.end(body);
  } catch {
    try { res.socket?.destroy(); } catch {}
  }
}
const ignore = () => {};
const BAD_REQUEST = "HTTP/1.1 400 Bad Request\r\ncontent-type: text/plain\r\ncontent-length: 11\r\nconnection: close\r\n\r\nBad request";

// Any local process can reach this listener, so nothing it sends may throw out of it: an uncaught
// exception would end the whole session (review I-1). Errors on the server, the sockets, the
// request and the reply are swallowed, a request the HTTP parser refuses gets a bare 400, and a
// handler that throws is answered 400.
// The socket answering a request is marked busy before the handler runs, so a close() the handler
// starts lets its page go out (the reply says connection: close) and drops only idle sockets.
function bindLoopback(handler, port) {
  const server = http.createServer();
  const sockets = new Set(), busy = new Set();
  server.on("connection", (s) => { sockets.add(s); s.on("error", ignore); s.on("close", () => { sockets.delete(s); busy.delete(s); }); });
  server.on("clientError", (_err, socket) => {
    try { if (socket.writable) socket.end(BAD_REQUEST); else socket.destroy(); } catch {}
  });
  server.on("request", (req, res) => {
    req.on("error", ignore); res.on("error", ignore);
    busy.add(req.socket); res.on("finish", () => busy.delete(req.socket));
    try { handler(req, res); } catch { answer(res, 400, "Bad request"); }
  });
  let closing = null;
  const close = () => (closing ??= new Promise((resolve) => {
    server.close(() => resolve());
    for (const s of sockets) if (!busy.has(s)) s.destroy();
    const last = setTimeout(() => { for (const s of sockets) s.destroy(); }, 1000);
    last.unref?.();
  }));
  return new Promise((resolve, reject) => {
    const onError = (e) => { server.off("listening", onListening); reject(e); };
    const onListening = () => { server.off("error", onError); server.on("error", ignore); resolve({ port: server.address().port, close }); };
    server.once("error", onError).once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

// Port `port` (1455 by default), else any free port; always 127.0.0.1, never localhost.
async function listen(handler, port) {
  try {
    return await bindLoopback(handler, port);
  } catch (e) {
    if (port === 0 || (e.code !== "EADDRINUSE" && e.code !== "EACCES")) throw e;
    return bindLoopback(handler, 0);
  }
}

// ---- the sign-in -----------------------------------------------------------------------------------

function exchangeError(res, tok) {
  if (isObject(tok)) {
    if (typeof tok.error === "string" && tok.error) return tok.error;
    if (isObject(tok.error) && (text(tok.error.code) || text(tok.error.type))) return text(tok.error.code) ?? tok.error.type;
    if (text(tok.error_code)) return tok.error_code;
  }
  return res.ok ? "no_access_token" : `http_${res.status}`;
}
const exchangeFailed = (code) => failure(`The code exchange failed: ${shown(code, 80)}.`);

const withDeadline = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000} s`)), ms);
  timer.unref?.();
  promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

// The account's model list, cached and handed to the registry. A failure still signs in (0 models);
// an empty list never replaces a cached one. The registry is told either way: the active account
// may have changed.
async function cacheModels({ token, clientId, fetchImpl, now, log }) {
  let count = 0;
  try {
    const rows = await withDeadline(fetchModelList({ token, fetchImpl }), MODEL_LIST_WAIT_MS);
    if (rows.length) {
      writeModelCache(clientId, rows, { nowS: Math.floor(now() / 1000) });
      count = rows.length;
    } else {
      log("openai sign-in: the model list was empty; any cached list is kept");
    }
  } catch (e) {
    log(`openai sign-in: the model list was not fetched (${shown(e?.message ?? e)})`);
  }
  try { reloadForeignList(); } catch (e) { log(`openai sign-in: the registry did not reload (${shown(e?.message ?? e)})`); }
  return count;
}

// Starts a sign-in. Resolves once the host id is saved and the listener is up, with the URL to open
// and `done`, which always resolves (never rejects) with the LoginResult:
//   { ok: true, email, clientId, models } | { ok: false, reason }
// cancel() ends a sign-in still waiting for the browser or the code exchange (the listener closes
// before `done` resolves, so the port is free); once the record is written it does nothing.
// deps = { fetchImpl, lock, now (ms), uuid?, log? }
export async function beginLogin(deps, { fresh = false, port = DEFAULT_PORT, timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  const { fetchImpl = fetch, lock, now = Date.now, uuid = () => crypto.randomUUID(), log = () => {} } = deps;
  signedInAtStart("openai"); // the registry's start-up snapshot is taken before this sign-in changes the file
  const disc = await discover({ fetchImpl });
  const file = tokenFile();

  // The host id, persisted before the browser opens (spec section 9).
  const store = await withFileLock(lock, file, () => {
    const current = readForWrite(file, { now, log });
    const next = ensureHostId(current, { now, uuid });
    if (next !== current) writeStore(next, file);
    return next;
  });
  const host = { ext_agent_host_id: store.ext_agent_host_id, host_id_created_at: store.host_id_created_at };
  const firstSignIn = Object.keys(store.accounts).length === 0;
  const active = fresh ? null : activeRecord(store);
  const pendingId = validClientId(store.pending?.client_id) ? store.pending.client_id : null;
  const clientId = active ? store.active_client_id : pendingId ?? DYNAMIC_CLIENT;
  const dynamic = clientId === DYNAMIC_CLIENT;
  const mode = active ? "reauth" : "new-registration";

  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(24).toString("base64url");
  const nonce = crypto.randomBytes(24).toString("base64url");

  let settled = false, received = false, cancelled = false, committed = false, timer = null, listener = null;
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });

  // Runs once the callback carries this attempt's state; returns the LoginResult.
  async function complete(q) {
    if (q.error) return failure(`OpenAI returned ${shown(q.error, 80)}${q.error_description ? `: ${shown(q.error_description)}` : ""}.`);
    if (!q.code) return failure(REASON.noCode);
    let issued = clientId;
    if (dynamic) {
      if (!validClientId(q.client_id)) return failure(REASON.noClient);
      issued = q.client_id;
      // Saved at once: the exchange may fail, and the next attempt must reuse this registration.
      await withFileLock(lock, file, () => {
        const s = storeOrEmpty(readForWrite(file, { now, log }), host);
        writeStore({ ...s, pending: { client_id: issued, saved_at: new Date(now()).toISOString() } }, file);
      });
    } else if (q.client_id !== null && q.client_id !== clientId) {
      return failure(REASON.otherClient);
    }
    if (cancelled) return failure(REASON.cancelled);

    let res, tok = null;
    try {
      const form = new URLSearchParams({ grant_type: "authorization_code", client_id: issued, code: q.code, code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE });
      res = await fetchImpl(disc.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: form.toString() });
      try { tok = await res.json(); } catch {}
    } catch {
      return exchangeFailed("network");
    }
    if (!res.ok || !isObject(tok) || !text(tok.access_token)) return exchangeFailed(exchangeError(res, tok));
    if (!text(tok.refresh_token)) return exchangeFailed("no_refresh_token");

    const checkWith = (jwks) => verifyIdToken(tok.id_token, { jwks, issuer: disc.issuer, clientId: issued, nonce, now: now() });
    let v = await checkWith(disc.jwks);
    if (!v.checks.signature && v.payload && !knowsKid(disc.jwks, decodeJwt(tok.id_token)?.header.kid)) {
      try { v = await checkWith((await discover({ fetchImpl, fresh: true })).jwks); } catch {}
    }
    if (!v.ok) {
      const names = ID_TOKEN_CHECKS.filter((k) => !v.checks[k]);
      return failure(`The ID token failed its ${listNames(names)} check${names.length > 1 ? "s" : ""}.`);
    }
    const subject = text(v.payload.sub);
    if (!subject) return failure("The ID token failed its subject check.");
    const scopes = typeof tok.scope === "string" ? tok.scope.split(/\s+/).filter(Boolean) : Array.isArray(tok.scope) ? tok.scope.filter((s) => typeof s === "string") : [];
    if (!scopes.includes(PLAN_SCOPE)) return failure(REASON.noPlan);

    const email = text(v.payload.email);
    let otherAccount = false;
    await withFileLock(lock, file, () => {
      if (cancelled) return;
      const s = storeOrEmpty(readForWrite(file, { now, log }), host);
      const held = isObject(s.accounts[issued]) ? s.accounts[issued] : null;
      if (held && text(held.subject) && held.subject !== subject) { otherAccount = true; return; }
      const previous = new Set(Array.isArray(held?.previous_client_ids) ? held.previous_client_ids.filter(validClientId) : []);
      for (const [id, r] of Object.entries(s.accounts)) if (id !== issued && isObject(r) && r.subject === subject && r.issuer === disc.issuer) previous.add(id);
      const nowS = Math.floor(now() / 1000), at = new Date(now()).toISOString();
      const lifetime = Number(tok.expires_in);
      const expiresIn = Number.isFinite(lifetime) && lifetime > 0 ? Math.floor(lifetime) : DEFAULT_EXPIRES_IN_S;
      const record = {
        issuer: disc.issuer, subject, email, client_id: issued, ext_agent_host_id: s.ext_agent_host_id,
        id_token: tok.id_token, access_token: tok.access_token, refresh_token: tok.refresh_token, token_type: text(tok.token_type) ?? "Bearer",
        expires_in: expiresIn, expires_at: nowS + expiresIn, earliest_refresh_at: epochSeconds(tok.earliest_refresh_at),
        scopes, plan_usage_enabled: true, saved_at: at, previous_client_ids: [...previous],
        login_checks: { ...v.checks, scope_plan: true, mode, at },
      };
      writeStore({ ...s, active_client_id: issued, pending: null, accounts: { ...s.accounts, [issued]: record } }, file);
      committed = true;
    });
    if (otherAccount) return failure(REASON.otherAccount);
    if (!committed) return failure(REASON.cancelled);
    log(`openai sign-in: ${mode} saved for client ${issued}`);
    const models = await cacheModels({ token: tok.access_token, clientId: issued, fetchImpl, now, log });
    return { ok: true, email, clientId: issued, models };
  }

  const end = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (!result.ok) log(`openai sign-in failed: ${result.reason}`);
    listener.close().then(() => resolveDone(result));
  };

  // Only an origin-form target ("/path?query") is parsed; an absolute or scheme-relative one, or one
  // that does not parse, is a 400 and leaves the attempt waiting. A callback with the wrong state
  // still ends the attempt (the brief's rule), with a 400 instead of the page.
  const handler = (req, res) => {
    const target = typeof req.url === "string" ? req.url : "";
    let u = null;
    if (target.startsWith("/") && !target.startsWith("//")) { try { u = new URL(target, "http://127.0.0.1"); } catch {} }
    if (!u) return answer(res, 400, "Bad request");
    if (req.method !== "GET" || u.pathname !== CALLBACK_PATH) return answer(res, 404, "Not found");
    if (!listener || settled || received) return answer(res, 400, "Bad request"); // nothing before the URL exists, one callback after
    const q = (k) => u.searchParams.get(k);
    const ours = sameSecret(q("state"), state);
    if (ours) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", connection: "close" });
      res.end(CALLBACK_PAGE);
    } else {
      answer(res, 400, "Bad request");
    }
    received = true;
    clearTimeout(timer);
    listener.close();
    if (!ours) return end(failure(REASON.state));
    complete({ code: q("code"), error: q("error"), error_description: q("error_description"), client_id: q("client_id") })
      .then(end, (e) => end(failure(`The sign-in couldn't be saved (${shown(e?.code ?? e?.message ?? e, 80)}).`)));
  };

  listener = await listen(handler, port);
  const redirectUri = `http://127.0.0.1:${listener.port}${CALLBACK_PATH}`;
  timer = setTimeout(() => { if (!received) end(failure(REASON.timeout)); }, timeoutMs);
  const url = buildAuthorizeUrl(disc.authorization_endpoint, {
    clientId, redirectUri, state, nonce, challenge, hostId: store.ext_agent_host_id,
    idTokenHint: active ? text(active.id_token) ?? undefined : undefined, loginHint: active ? text(active.email) ?? undefined : undefined,
  });
  const cancel = () => {
    if (settled || committed) return;
    cancelled = true;
    end(failure(REASON.cancelled));
  };
  return { url, redirectUri, firstSignIn, done, cancel };
}
