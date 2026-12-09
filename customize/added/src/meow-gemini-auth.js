// The Google link (spec sections 9 to 11): agy's own login, read from the Secret Service keyring
// with secret-tool and refreshed by running `agy models`, which makes agy refresh and store its
// token. Meowcode never writes the keyring, never keeps or uses the refresh token, never logs the
// token or agy's output, and links on Linux only. The link record, <config dir>/providers/
// google.json, holds no token; its presence is what "signed in" means for Google.
//
// Every link problem rejects token() or refresh() with a GeminiAuthProblem, a ProviderAuthError
// whose failure is terminal, so the provider fetch ends the request at once: no provider request,
// no retry wait.
//
// Pure: it imports only the provider leaf module (meow-provider-errors.js), never meow-models.js,
// which imports this module.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ProviderAuthError, fsyncDir, providersDir } from "./meow-provider-errors.js";

export const KEYRING_ARGS = Object.freeze(["lookup", "service", "gemini", "username", "antigravity"]);
export const KEYRING_TIMEOUT_MS = 10000;
export const AGY_TIMEOUT_MS = 60000;
export const REFRESH_MARGIN_MS = 300000;
// Where a program resolves under a test mark when its override is unset: a path that cannot exist,
// so a test never falls back to the real secret-tool or agy.
export const MISSING_PROGRAM = Object.freeze({ "secret-tool": "/nonexistent/meowcode-fake-secret-tool", agy: "/nonexistent/meowcode-fake-agy" });

const LINK_VERSION = 1;
const LINK_FILE_NAME = "google.json";
// The link record's fields, in the order they are written (spec section 9); nothing else is kept.
const LINK_FIELDS = Object.freeze(["version", "source", "email", "project", "tier", "linkedAt", "noticeShownAt"]);
const DETAIL_MAX = 120;
export const KILL_GRACE_MS = 2000;
const NOT_MOVED_LINE = "agy did not move the token's expiry; using the current token until it expires";

// Spec section 9, "Link failures": the text a request ends with, and /gemini login's.
export const AUTH_MESSAGES = Object.freeze({
  not_linked: () => "Gemini models need `/gemini login`",
  platform: () => "Gemini linking reads agy's login from the Secret Service keyring, which this version supports on Linux only.",
  agy_missing: () => "agy (the Antigravity CLI) is not installed or not on PATH. Install it, run `agy` once and sign in, then run /gemini login.",
  // A silent exit 1 from secret-tool: no item, or a locked keyring whose unlock prompt was dismissed
  // (controller ruling 119), so the text names both.
  agy_signed_out: () => "Gemini couldn't read agy's login: agy is signed out or the keyring is locked. Unlock it, or sign in to agy again, then run /gemini login.",
  keyring_locked: () => "The keyring is locked. Unlock it (your desktop session's login keyring), then try again.",
  keyring_missing: (detail) => `No Secret Service keyring is reachable (${detail}). Meowcode reads agy's login only from the keyring.`,
  login_unreadable: () => "agy's keyring entry is not in a form Meowcode knows; agy may have changed it.",
  refresh_failed: (detail) => `\`agy models\` failed (${detail}), so the Google token was not refreshed. Run \`agy\` to check its sign-in.`,
  refresh_stuck: (detail) => `agy ran but did not refresh the Google token (it expired at ${detail}). Run \`agy\` once to check its sign-in.`,
  // A link record with no project (hand-edited, or written by an older login): every Code Assist
  // request needs one, so none is sent (controller ruling 125). /gemini login's text for the same case.
  no_project: () => "Google returned no Code Assist project for this account. Open agy once so it sets one up, then run /gemini login.",
});

export class GeminiAuthProblem extends ProviderAuthError {
  constructor(kind, detail) {
    super({ kind: "terminal", code: kind, message: AUTH_MESSAGES[kind](detail) });
    this.name = "GeminiAuthProblem";
    this.kind = kind;
  }
}

// ---- programs ------------------------------------------------------------------------------------

// The program each logical name runs. Without a test mark, the real names on PATH, and the
// overrides are ignored. With one (MEOWCODE_FAKE_PROVIDER, or MEOWCODE_TEST, which only the test
// preload sets), MEOWCODE_SECRET_TOOL and MEOWCODE_AGY, or MISSING_PROGRAM's path for one unset.
function programsNow(env = process.env) {
  const marked = Boolean(env.MEOWCODE_FAKE_PROVIDER) || Boolean(env.MEOWCODE_TEST);
  if (!marked) return { "secret-tool": "secret-tool", agy: "agy" };
  return { "secret-tool": env.MEOWCODE_SECRET_TOOL || MISSING_PROGRAM["secret-tool"], agy: env.MEOWCODE_AGY || MISSING_PROGRAM.agy };
}

const result = (fields) => ({ code: null, stdout: "", stderr: "", timedOut: false, missing: false, ...fields });

// Process groups that were sent SIGTERM at a timeout and are owed a SIGKILL once the grace ends.
// The grace timer does not hold the process open, so an exit before it fires sends the SIGKILL
// from the exit hook instead: no helper of a timed-out program outlives this process.
const owedKill = new Set();
// secret-tool groups still running. One may be waiting on the desktop's unlock prompt, so the exit
// hook sends it SIGTERM: the prompt does not outlive Meowcode. agy is left to finish: it may be
// storing the token it just refreshed.
const running = new Set();
let exitHooked = false;
function signalGroup(pgid, signal) {
  try { process.kill(-pgid, signal); } catch {}   // ESRCH: the group is gone already
}
// The hook runs on process.exit and on a natural end. Meowcode's SIGINT, SIGTERM and SIGHUP
// handlers (upstream's shutdown manager; SIGHUP is shutdown(129)) end in process.exit, so a death
// by any of them runs it too. Inside the background daemon a SIGHUP is ignored unless the session
// owns the terminal, so the process lives on. Only a SIGKILL, or a signal upstream does not handle
// (SIGQUIT, for one), skips the hook.
function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", () => {
    for (const g of running) signalGroup(g, "SIGTERM");
    running.clear();
    for (const g of owedKill) signalGroup(g, "SIGKILL");
    owedKill.clear();
  });
}
function endGroup(pgid) {
  // a pid of 0 or 1 would signal this process's own group or every process this user may signal
  if (!Number.isInteger(pgid) || pgid <= 1) return;
  signalGroup(pgid, "SIGTERM");
  owedKill.add(pgid);
  hookExit();
  const hard = setTimeout(() => { owedKill.delete(pgid); signalGroup(pgid, "SIGKILL"); }, KILL_GRACE_MS);
  hard.unref?.();
}

// Tests: how many secret-tool groups are still tracked as running.
export const _runningGroups = () => running.size;

// Runs `program` with stdin closed, as the leader of its own process group. agy's output is
// discarded (spec section 10) unless the caller reads `agy --version`; secret-tool's is read. At `timeoutMs` the whole group is sent
// SIGTERM, and SIGKILL after KILL_GRACE_MS whether or not it is still there, so a helper the
// program started goes too; the call resolves at once, never waiting on the pipes, which such a
// helper may hold open. A program that is not there resolves `missing`; one that cannot start for
// another reason resolves `spawnError` (its code). With `endOnExit`, the group is tracked while it
// runs and sent SIGTERM should this process exit first.
async function runProgram(program, args, { timeoutMs, quiet, endOnExit = false }) {
  let proc;
  try {
    proc = Bun.spawn([program, ...args], { detached: true, stdin: "ignore", stdout: quiet ? "ignore" : "pipe", stderr: quiet ? "ignore" : "pipe" });
  } catch (e) {
    if (e?.code === "ENOENT") return result({ missing: true });
    return result({ spawnError: String(e?.code ?? e?.message ?? e).slice(0, DETAIL_MAX) });
  }
  const tracked = endOnExit && Number.isInteger(proc.pid) && proc.pid > 1;
  if (tracked) {
    running.add(proc.pid);
    hookExit();
  }
  const finished = Promise.all([
    proc.exited,
    quiet ? "" : new Response(proc.stdout).text(),
    quiet ? "" : new Response(proc.stderr).text(),
  ]);
  finished.catch(() => {});
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  try {
    const done = await Promise.race([finished, limit]);
    if (done === null) {
      endGroup(proc.pid);
      try { proc.unref(); } catch {}
      return result({ timedOut: true, pid: proc.pid });
    }
    const [code, stdout, stderr] = done;
    return result({ code, stdout, stderr, signal: proc.signalCode ?? null });
  } finally {
    clearTimeout(timer);
    if (tracked) running.delete(proc.pid);
  }
}

// The debug log the default deps write to, installed by the composition root (Meowcode's logDebug);
// null uninstalls it. Nothing here ever logs the token or agy's output.
let authLog = null;
export function setGeminiAuthLog(fn) {
  authLog = typeof fn === "function" ? fn : null;
}

// deps = { run(name, args, { timeoutMs }), which(name), now(), platform, log(line), programs }.
// run and which take the logical name ("secret-tool" or "agy") and resolve it through `programs`,
// which is read once, here. log writes to the installed debug log, read on every line.
export function defaultGeminiDeps() {
  const programs = programsNow();
  return {
    programs,
    platform: process.platform,
    now: Date.now,
    log: (line) => authLog?.(line),
    which: (name) => Bun.which(programs[name]) ?? null,
    // agy's output is discarded unless the caller asks to read it (`agy --version`, for /gemini status)
    // only `agy --version` may be read: agy's other output (a refresh's) is never kept
    run: (name, args, { timeoutMs, readOutput = false }) => runProgram(programs[name], args, { timeoutMs, quiet: name === "agy" && !(readOutput && args.length === 1 && args[0] === "--version"), endOnExit: name === "secret-tool" }),
  };
}

// ---- the keyring and agy -------------------------------------------------------------------------

const firstLine = (text) => String(text ?? "").split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, DETAIL_MAX) ?? "";
const LOCKED_RE = /locked|unlock|dismiss/i;
const NO_SERVICE_RE = /d-?bus|org\.freedesktop\.secrets|ServiceUnknown|\.service files/i;

// Keeps token.access_token, token.expiry and id_token_email; nothing else of the item is kept.
function parseLogin(stdout) {
  let item;
  try { item = JSON.parse(stdout); } catch { throw new GeminiAuthProblem("login_unreadable"); }
  const token = item && typeof item === "object" && !Array.isArray(item) ? item.token : null;
  const accessToken = token && typeof token === "object" ? token.access_token : null;
  const expiresAt = token && typeof token.expiry === "string" ? Date.parse(token.expiry) : NaN;
  if (typeof accessToken !== "string" || !accessToken || !Number.isFinite(expiresAt)) throw new GeminiAuthProblem("login_unreadable");
  return { accessToken, expiresAt, email: typeof item.id_token_email === "string" && item.id_token_email ? item.id_token_email : null };
}

// agy's login from the keyring: { accessToken, expiresAt (ms), email }, or a GeminiAuthProblem.
export async function readAgyLogin(deps) {
  if (deps.platform !== "linux") throw new GeminiAuthProblem("platform");
  const r = await deps.run("secret-tool", [...KEYRING_ARGS], { timeoutMs: KEYRING_TIMEOUT_MS });
  if (r.missing) throw new GeminiAuthProblem("keyring_missing", "secret-tool is not installed (package libsecret)");
  if (r.spawnError) throw new GeminiAuthProblem("keyring_missing", `secret-tool could not start: ${r.spawnError}`);
  if (r.timedOut) throw new GeminiAuthProblem("keyring_locked");
  if (r.code === 0) return parseLogin(r.stdout);
  const stderr = String(r.stderr ?? "");
  if (LOCKED_RE.test(stderr)) throw new GeminiAuthProblem("keyring_locked");
  if (NO_SERVICE_RE.test(stderr)) throw new GeminiAuthProblem("keyring_missing", firstLine(stderr));
  if (r.code === 1 && !String(r.stdout ?? "").trim() && !stderr.trim()) throw new GeminiAuthProblem("agy_signed_out");
  throw new GeminiAuthProblem("keyring_missing", firstLine(stderr) || `secret-tool exit ${r.code}`);
}

// Runs `agy models`, which refreshes and stores agy's token. Resolves once it exits 0.
export async function refreshThroughAgy(deps) {
  if (!deps.which("agy")) throw new GeminiAuthProblem("agy_missing");
  const r = await deps.run("agy", ["models"], { timeoutMs: AGY_TIMEOUT_MS });
  if (r.missing) throw new GeminiAuthProblem("agy_missing");
  if (r.spawnError) throw new GeminiAuthProblem("refresh_failed", `could not start: ${r.spawnError}`);
  if (r.timedOut) throw new GeminiAuthProblem("refresh_failed", `timed out after ${Math.round(AGY_TIMEOUT_MS / 1000)} s`);
  if (r.code !== 0) throw new GeminiAuthProblem("refresh_failed", r.code == null && r.signal ? `signal ${r.signal}` : `exit ${r.code}`);
}

// ---- the link record -----------------------------------------------------------------------------

export const linkFile = () => path.join(providersDir(), LINK_FILE_NAME);

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// The record, or null when the file is missing, unreadable, not JSON or not version 1.
export function readLink() {
  try {
    const record = JSON.parse(fs.readFileSync(linkFile(), "utf8"));
    return isObject(record) && record.version === LINK_VERSION ? record : null;
  } catch {
    return null;
  }
}

// Owner-only, atomic and durable: providers/ at 0700, a 0600 temp file beside the record, fsync,
// rename, then an fsync of the directory, as the OpenAI token file is written. Only LINK_FIELDS
// are written, so no token or other stray field a caller passes ever reaches the disk.
export function writeLink(record) {
  const kept = Object.fromEntries(LINK_FIELDS.map((key) => [key, record?.[key]]));
  const dir = providersDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = linkFile();
  const temp = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeSync(fd, `${JSON.stringify(kept, null, 2)}\n`);
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temp, file);
  } catch (e) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw e;
  }
  fsyncDir(dir);
}

// Whether a link record names a project every Code Assist request can carry.
const hasProject = (link) => typeof link?.project === "string" && link.project !== "";

export function removeLink() {
  fs.rmSync(linkFile(), { force: true });
}

// ---- the auth ------------------------------------------------------------------------------------

// The process's Google auth. login() keeps agy's login in memory until REFRESH_MARGIN_MS before its
// expiry, then runs one `agy models` for every waiting caller and reads the keyring again. When agy
// did not move the expiry, the old login is used until it expires, without running agy again for
// it; at or past that expiry one more refresh runs, and an expiry still not moved is refresh_stuck.
// forget() drops what is held (for /gemini login and logout), so a token never outlives its link;
// an `agy models` in flight runs on and is shared.
export function createGeminiAuth(deps = defaultGeminiDeps()) {
  const say = (line) => { try { deps.log?.(line); } catch {} };
  let memo = null;       // { accessToken, expiresAt, email }
  let held = null;       // an expiry agy did not move, used until it passes
  let generation = 0;    // forget() moves it on; work started before then keeps nothing
  let loginFlight = null, refreshFlight = null, agyFlight = null;

  const fresh = (login) => login.expiresAt - deps.now() > REFRESH_MARGIN_MS;
  const keep = (gen, login, heldExpiry) => { if (gen === generation) { memo = login; held = heldExpiry; } };

  // One flight per kind: callers that arrive while it runs share it; it clears itself only if it
  // is still the current one (forget() may have dropped it).
  function single(get, set, work) {
    const current = get();
    if (current) return current;
    const flight = work().finally(() => { if (get() === flight) set(null); });
    set(flight);
    return flight;
  }
  const runAgy = () => single(() => agyFlight, (f) => { agyFlight = f; }, () => refreshThroughAgy(deps));

  async function loadLogin() {
    const gen = generation;
    const before = await readAgyLogin(deps);
    if (fresh(before)) { keep(gen, before, null); return before; }
    await runAgy();
    const after = await readAgyLogin(deps);
    if (after.expiresAt > before.expiresAt) { keep(gen, after, null); return after; }
    if (deps.now() < before.expiresAt) {
      say(NOT_MOVED_LINE);
      keep(gen, before, before.expiresAt);
      return before;
    }
    throw new GeminiAuthProblem("refresh_stuck", new Date(before.expiresAt).toISOString());
  }

  async function login() {
    if (memo && (fresh(memo) || (held !== null && memo.expiresAt === held && deps.now() < held))) return memo;
    const { accessToken, expiresAt, email } = await single(() => loginFlight, (f) => { loginFlight = f; }, loadLogin);
    return { accessToken, expiresAt, email };
  }

  async function refreshAfter401() {
    const gen = generation;
    const prev = memo;
    await runAgy();
    const after = await readAgyLogin(deps);
    const moved = !prev || after.expiresAt > prev.expiresAt;
    if (moved) keep(gen, after, null);
    return moved;
  }

  return {
    async token() {
      const link = readLink();
      if (!link) return null;
      if (!hasProject(link)) throw new GeminiAuthProblem("no_project");
      return (await login()).accessToken;
    },
    // After a 401: one `agy models` whatever expiry is held, then the keyring. `observed` (the
    // token that was refused) is not needed: agy decides what it refreshes.
    refresh(_observed) {
      return single(() => refreshFlight, (f) => { refreshFlight = f; }, refreshAfter401);
    },
    wire() {
      const link = readLink();
      return link && hasProject(link) ? { project: link.project } : {};
    },
    login,
    signedIn: () => readLink() !== null,
    forget() {
      generation += 1;
      memo = null; held = null;
      // An `agy models` already running is kept: it refreshes agy's own login, whichever account
      // that is, and a login right after forget() joins it rather than starting a second one.
      loginFlight = null; refreshFlight = null;
    },
  };
}

// The process's default instance, built on first use.
let defaultAuth = null;
const instance = () => (defaultAuth ??= createGeminiAuth());
export const geminiAuth = {
  token: () => instance().token(),
  refresh: (observed) => instance().refresh(observed),
  wire: () => instance().wire(),
  login: () => instance().login(),
  signedIn: () => instance().signedIn(),
  forget: () => { if (defaultAuth) defaultAuth.forget(); },
};

// Tests: drops the default instance, and with it the memoized login, any refresh in flight and the
// held expiry.
export function _resetGeminiAuth() {
  if (defaultAuth) defaultAuth.forget();
  defaultAuth = null;
}
