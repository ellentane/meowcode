import "./support/gemini-env.js";
// The Google link (spec sections 9 to 11): agy's keyring login read through secret-tool, refreshed
// by running `agy models`, the link record, and each link failure as a terminal GeminiAuthProblem.
// Every case injects its programs: nothing here runs the real secret-tool or agy, reads the owner's
// keyring or agy login, or reaches Google. The two cases that spawn a process run a script written
// into a temp dir.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanProviders } from "./support/openai-env.js";
import { LINK } from "./support/gemini-env.js";
import { ProviderAuthError } from "../customize/added/src/meow-provider-errors.js";
import { PROVIDERS } from "../customize/added/src/meow-models-hand.js";
import {
  AGY_TIMEOUT_MS, AUTH_MESSAGES, GeminiAuthProblem, KEYRING_ARGS, KEYRING_TIMEOUT_MS, KILL_GRACE_MS, MISSING_PROGRAM, REFRESH_MARGIN_MS,
  _resetGeminiAuth, createGeminiAuth, defaultGeminiDeps, geminiAuth, linkFile, readLink, removeLink, setGeminiAuthLog, writeLink,
} from "../customize/added/src/meow-gemini-auth.js";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const item = (accessToken, expiresInMs) => JSON.stringify({ token: { access_token: accessToken, token_type: "Bearer", refresh_token: "gg-refresh-never-read",
  expiry: new Date(NOW + expiresInMs).toISOString(), expires_in: 3599 }, auth_method: "consumer", id_token_email: "owner@example.test" });
const ok = (stdout) => ({ code: 0, stdout, stderr: "" });

// Answers each run() with the next queued result, records [name, args, timeoutMs] and log lines.
function deps(script, { slowAgyMs = 0, agyOnPath = true } = {}) {
  const queue = [...script], calls = [], lines = [];
  return {
    calls, lines, platform: "linux", now: () => NOW, log: (line) => lines.push(line),
    which: (name) => (name === "agy" && !agyOnPath ? null : `/usr/bin/${name}`),
    run: async (name, args, { timeoutMs }) => {
      calls.push([name, args, timeoutMs]);
      if (name === "agy" && slowAgyMs) await Bun.sleep(slowAgyMs);
      if (!queue.length) throw new Error(`deps: no result queued for ${name}`);
      return { code: 0, stdout: "", stderr: "", timedOut: false, missing: false, ...queue.shift() };
    },
  };
}
function restoreEnv(vars) {
  for (const [key, value] of Object.entries(vars)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
}
const tempScript = (name, body) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), `meowcode-${name}-`)), name);
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
};

beforeEach(() => { _resetGeminiAuth(); cleanProviders(); });
afterEach(() => { cleanProviders(); });

test("the constants", () => {
  expect(KEYRING_ARGS).toEqual(["lookup", "service", "gemini", "username", "antigravity"]);
  expect([KEYRING_TIMEOUT_MS, AGY_TIMEOUT_MS, REFRESH_MARGIN_MS]).toEqual([10000, 60000, 300000]);
  expect(MISSING_PROGRAM).toEqual({ "secret-tool": "/nonexistent/meowcode-fake-secret-tool", agy: "/nonexistent/meowcode-fake-agy" });
  // ruling 125: nothing is signed out (the link and agy's login stay), so Google's text says what failed
  expect(PROVIDERS.google.signedOutAfterRefresh).toBe("Google refused the token, and refreshing it through agy didn't help: sign in again in agy, then retry.");
  expect(PROVIDERS.openai.signedOutAfterRefresh).toBe("Signed out of ChatGPT: run `/openai login`");
});
test("not linked: token() is null and runs nothing", async () => {
  const d = deps([]); expect(await createGeminiAuth(d).token()).toBeNull(); expect(d.calls).toEqual([]);
});
test("a fresh keyring token is used, and read once while it stays fresh", async () => {
  writeLink(LINK); const d = deps([ok(item("gg-1", 3600e3))]); const a = createGeminiAuth(d);
  expect(await a.token()).toBe("gg-1"); expect(await a.token()).toBe("gg-1");
  expect(d.calls).toEqual([["secret-tool", KEYRING_ARGS, 10000]]);
});
test("near expiry: agy models runs once, then the keyring is read again", async () => {
  writeLink(LINK); const d = deps([ok(item("gg-1", 240e3)), ok(""), ok(item("gg-2", 3600e3))]);
  expect(await createGeminiAuth(d).token()).toBe("gg-2");
  expect(d.calls).toEqual([["secret-tool", KEYRING_ARGS, 10000], ["agy", ["models"], 60000], ["secret-tool", KEYRING_ARGS, 10000]]);
});
test("ten concurrent token() calls near expiry run agy once", async () => {          // Review Focus 1
  writeLink(LINK); const d = deps([ok(item("gg-1", 240e3)), ok(""), ok(item("gg-2", 3600e3))], { slowAgyMs: 50 });
  const a = createGeminiAuth(d);
  expect(await Promise.all(Array.from({ length: 10 }, () => a.token()))).toEqual(Array(10).fill("gg-2"));
  expect(d.calls.filter(c => c[0] === "agy").length).toBe(1);
});
test("an agy models that hangs fails at 60 s with refresh_failed", async () => {        // Review Focus 1
  writeLink(LINK); const d = deps([ok(item("gg-1", -60e3)), { timedOut: true }]);
  const err = await createGeminiAuth(d).token().catch(e => e);
  expect(err).toBeInstanceOf(GeminiAuthProblem); expect(err).toBeInstanceOf(ProviderAuthError); expect(err.kind).toBe("refresh_failed");
  expect(err.failure).toEqual({ kind: "terminal", code: "refresh_failed", message: AUTH_MESSAGES.refresh_failed("timed out after 60 s") });
  expect(d.calls.find(c => c[0] === "agy")[2]).toBe(60000);
});
test("a secret-tool that hangs is keyring_locked after 10 s", async () => {             // Review Focus 2
  writeLink(LINK); const err = await createGeminiAuth(deps([{ timedOut: true }])).token().catch(e => e);
  expect(err.kind).toBe("keyring_locked");
  expect(err.failure.message).toBe("The keyring is locked. Unlock it (your desktop session's login keyring), then try again.");
});
test("each failure kind and its message", async () => {                              // Review Focus 2
  const cases = [
    [[{ missing: true }], "keyring_missing", "No Secret Service keyring is reachable (secret-tool is not installed (package libsecret)). Meowcode reads agy's login only from the keyring."],
    [[{ code: 1, stderr: "Cannot autolaunch D-Bus without X11 $DISPLAY\n" }], "keyring_missing", "No Secret Service keyring is reachable (Cannot autolaunch D-Bus without X11 $DISPLAY). Meowcode reads agy's login only from the keyring."],
    [[{ code: 1, stdout: "", stderr: "" }], "agy_signed_out", "Gemini couldn't read agy's login: agy is signed out or the keyring is locked. Unlock it, or sign in to agy again, then run /gemini login."],
    [[{ code: 1, stderr: "secret-tool: Cannot get secret of a locked object" }], "keyring_locked", "The keyring is locked. Unlock it (your desktop session's login keyring), then try again."],
    [[ok("not json")], "login_unreadable", "agy's keyring entry is not in a form Meowcode knows; agy may have changed it."],
    [[ok(item("gg-1", -60e3))], "agy_missing", "agy (the Antigravity CLI) is not installed or not on PATH. Install it, run `agy` once and sign in, then run /gemini login.", { agyOnPath: false }],
    [[ok(item("gg-1", -60e3)), { code: 2 }], "refresh_failed", "`agy models` failed (exit 2), so the Google token was not refreshed. Run `agy` to check its sign-in."],
    [[ok(item("gg-1", -60e3)), ok(""), ok(item("gg-1", -60e3))], "refresh_stuck", `agy ran but did not refresh the Google token (it expired at ${new Date(NOW - 60e3).toISOString()}). Run \`agy\` once to check its sign-in.`],
  ];
  for (const [script, kind, message, opts] of cases) {
    _resetGeminiAuth(); writeLink(LINK);
    const err = await createGeminiAuth(deps(script, opts)).token().catch(e => e);
    expect([err.kind, err.failure.kind, err.failure.message]).toEqual([kind, "terminal", message]);
  }
  _resetGeminiAuth(); writeLink(LINK);
  expect((await createGeminiAuth({ ...deps([]), platform: "darwin" }).token().catch(e => e)).failure.message)
    .toBe("Gemini linking reads agy's login from the Secret Service keyring, which this version supports on Linux only.");
});
test("the rest of secret-tool's failures, and what parsing keeps", async () => {
  const kindOf = async (script, opts) => { const e = await createGeminiAuth(deps(script, opts)).token().catch(x => x); return [e.kind, e.failure.message]; };
  writeLink(LINK);
  const long = "x".repeat(200);
  expect(await kindOf([{ code: 1, stderr: `Error calling StartServiceByName for org.freedesktop.secrets: ${long}\nsecond line` }]))
    .toEqual(["keyring_missing", AUTH_MESSAGES.keyring_missing(`Error calling StartServiceByName for org.freedesktop.secrets: ${long}`.slice(0, 120))]);
  expect((await kindOf([{ code: 1, stderr: "The request to unlock the item was dismissed" }]))[0]).toBe("keyring_locked");
  expect(await kindOf([{ code: 3, stderr: "something else\n" }])).toEqual(["keyring_missing", AUTH_MESSAGES.keyring_missing("something else")]);
  expect(await kindOf([{ code: 3 }])).toEqual(["keyring_missing", AUTH_MESSAGES.keyring_missing("secret-tool exit 3")]);
  expect(await kindOf([{ spawnError: "EACCES" }])).toEqual(["keyring_missing", AUTH_MESSAGES.keyring_missing("secret-tool could not start: EACCES")]);
  for (const bad of [{}, { token: {} }, { token: { access_token: "", expiry: "2026-12-01T11:00:00Z" } }, { token: { access_token: "a", expiry: "soon" } }, { token: { access_token: 7, expiry: "2026-12-01T11:00:00Z" } }, [1], null])
    expect((await kindOf([ok(JSON.stringify(bad))]))[0]).toBe("login_unreadable");
  const login = await createGeminiAuth(deps([ok(JSON.stringify({ token: { access_token: "gg-1", expiry: "2026-12-01T11:00:00Z" } }))])).login();
  expect(login).toEqual({ accessToken: "gg-1", expiresAt: Date.parse("2026-12-01T11:00:00Z"), email: null });
});
test("agy that is not found when spawned, or that cannot start", async () => {
  writeLink(LINK);
  const kindOf = async (script) => { const e = await createGeminiAuth(deps(script)).token().catch(x => x); return [e.kind, e.failure.message]; };
  expect((await kindOf([ok(item("gg-1", -60e3)), { missing: true }]))[0]).toBe("agy_missing");
  expect(await kindOf([ok(item("gg-1", -60e3)), { spawnError: "EACCES" }])).toEqual(["refresh_failed", AUTH_MESSAGES.refresh_failed("could not start: EACCES")]);
  expect(await kindOf([ok(item("gg-1", -60e3)), { code: null, signal: "SIGKILL" }])).toEqual(["refresh_failed", AUTH_MESSAGES.refresh_failed("signal SIGKILL")]);
});
test("an expiry agy did not move keeps a token that has not expired, and agy runs once for it", async () => {
  writeLink(LINK); const d = deps([ok(item("gg-1", 120e3)), ok(""), ok(item("gg-1", 120e3))]); const a = createGeminiAuth(d);
  for (let i = 0; i < 3; i++) expect(await a.token()).toBe("gg-1");
  expect(d.calls.filter(c => c[0] === "agy").length).toBe(1); expect(d.lines.some(l => l.includes("did not move"))).toBe(true);
});
test("a held expiry: agy runs again once it passes, and refresh_stuck names the old expiry", async () => {
  writeLink(LINK); let now = NOW;
  const d = { ...deps([ok(item("gg-1", 120e3)), ok(""), ok(item("gg-1", 120e3)), ok(item("gg-1", 120e3)), ok(""), ok(item("gg-1", 120e3))]), now: () => now };
  const a = createGeminiAuth(d);
  expect(await a.token()).toBe("gg-1");
  now = NOW + 119e3; expect(await a.token()).toBe("gg-1"); expect(d.calls.filter(c => c[0] === "agy").length).toBe(1);
  now = NOW + 120e3; const err = await a.token().catch(e => e);
  expect([err.kind, err.failure.message]).toEqual(["refresh_stuck", AUTH_MESSAGES.refresh_stuck(new Date(NOW + 120e3).toISOString())]);
  expect(d.calls.filter(c => c[0] === "agy").length).toBe(2);
});
test("a refresh that gave an earlier expiry keeps the old login", async () => {
  writeLink(LINK); const d = deps([ok(item("gg-1", 240e3)), ok(""), ok(item("gg-2", 120e3))]);
  expect(await createGeminiAuth(d).token()).toBe("gg-1");
});
test("refresh() after a 401 runs agy and says whether the expiry moved", async () => {
  writeLink(LINK);
  expect(await createGeminiAuth(deps([ok(""), ok(item("gg-2", 3600e3))])).refresh()).toBe(true);
  _resetGeminiAuth();
  const a = createGeminiAuth(deps([ok(item("gg-1", 3600e3)), ok(""), ok(item("gg-1", 3600e3))])); await a.token();
  expect(await a.refresh("gg-1")).toBe(false);
});
test("refresh() runs agy whatever expiry is held, once for concurrent callers, and uses a moved token", async () => {
  writeLink(LINK);
  const d = deps([ok(item("gg-1", 120e3)), ok(""), ok(item("gg-1", 120e3)), ok(""), ok(item("gg-2", 3600e3))], { slowAgyMs: 30 });
  const a = createGeminiAuth(d);
  expect(await a.token()).toBe("gg-1");                                       // the expiry is held now
  expect(await Promise.all([a.refresh(), a.refresh(), a.refresh()])).toEqual([true, true, true]);
  expect(d.calls.filter(c => c[0] === "agy").length).toBe(2);
  expect(await a.token()).toBe("gg-2");
  const err = await createGeminiAuth(deps([{ timedOut: true }])).refresh().catch(e => e);
  expect([err instanceof GeminiAuthProblem, err.kind]).toEqual([true, "refresh_failed"]);
});
test("the login holds no refresh token, and no log line holds the token", async () => {
  writeLink(LINK); const d = deps([ok(item("gg-secret-1", 240e3)), ok(""), ok(item("gg-secret-2", 120e3))]);
  const login = await createGeminiAuth(d).login();
  expect(Object.keys(login).sort()).toEqual(["accessToken", "email", "expiresAt"]);
  expect(d.lines.join("\n")).not.toMatch(/gg-secret|gg-refresh/);
});
test("a GeminiAuthProblem's message and failure", () => {
  const e = new GeminiAuthProblem("keyring_missing", "no bus");
  expect([e instanceof ProviderAuthError, e.kind, e.message, e.failure]).toEqual([true, "keyring_missing", AUTH_MESSAGES.keyring_missing("no bus"),
    { kind: "terminal", code: "keyring_missing", message: AUTH_MESSAGES.keyring_missing("no bus") }]);
  expect(AUTH_MESSAGES.not_linked()).toBe("Gemini models need `/gemini login`");
});
test("the link record: 0600, atomic, junk ignored, removed; wire() gives its project", () => {
  writeLink(LINK);
  expect(fs.statSync(linkFile()).mode & 0o777).toBe(0o600); expect(readLink()).toEqual(LINK);
  expect(createGeminiAuth(deps([])).wire()).toEqual({ project: "proj-test" });
  fs.writeFileSync(linkFile(), "{junk"); expect(readLink()).toBeNull();
  removeLink(); expect(readLink()).toBeNull(); expect(createGeminiAuth(deps([])).wire()).toEqual({});
});
test("a link record without a project gives no wire fields, and token() refuses it before any program runs", async () => {   // ruling 125 M-3
  for (const project of ["", undefined, 7, null]) {
    cleanProviders(); writeLink({ ...LINK, project });
    const d = deps([]);
    const auth = createGeminiAuth(d);
    expect(auth.wire()).toEqual({});
    const err = await auth.token().catch((e) => e);
    expect([err instanceof GeminiAuthProblem, err.kind, err.failure]).toEqual([true, "no_project", { kind: "terminal", code: "no_project", message: AUTH_MESSAGES.no_project() }]);
    expect(d.calls).toEqual([]);                                                      // neither secret-tool nor agy ran
    expect(auth.signedIn()).toBe(true);                                               // linked, but not usable
  }
  expect(AUTH_MESSAGES.no_project()).toBe("Google returned no Code Assist project for this account. Open agy once so it sets one up, then run /gemini login.");
});
test("the link record's directory and file, and a version this code does not know", () => {
  cleanProviders(); writeLink(LINK);
  expect(fs.statSync(path.dirname(linkFile())).mode & 0o777).toBe(0o700);
  expect(path.basename(linkFile())).toBe("google.json");
  expect(fs.readdirSync(path.dirname(linkFile()))).toEqual(["google.json"]);   // no temp file left
  fs.writeFileSync(linkFile(), JSON.stringify({ ...LINK, version: 2 })); expect(readLink()).toBeNull();
  removeLink(); removeLink();                                                    // removing twice is fine
});
test("writeLink is durable: the file's fsync, the rename, then the directory's fsync", () => {
  const realFsync = fs.fsyncSync, realRename = fs.renameSync, events = [];
  const fsync = spyOn(fs, "fsyncSync").mockImplementation((fd) => { events.push(fs.fstatSync(fd).isDirectory() ? `fsync dir ${fd}` : "fsync file"); return realFsync(fd); });
  const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => { events.push(`rename to ${path.basename(to)}`); return realRename(from, to); });
  const opened = spyOn(fs, "openSync");
  try { writeLink(LINK); } finally { fsync.mockRestore(); rename.mockRestore(); }
  const dirFd = opened.mock.calls.findIndex(([p]) => p === path.dirname(linkFile()));
  const fd = opened.mock.results[dirFd]?.value; opened.mockRestore();
  expect(events).toEqual(["fsync file", "rename to google.json", `fsync dir ${fd}`]);
  expect(readLink()).toEqual(LINK);
});
test("writeLink keeps only the link record's fields, in their order", () => {
  const { email, ...rest } = LINK;
  writeLink({ accessToken: "gg-secret", ...rest, email, refresh_token: "gg-refresh", extra: { a: 1 } });
  const text = fs.readFileSync(linkFile(), "utf8");
  expect(text).not.toMatch(/gg-secret|gg-refresh|extra/);
  expect(Object.keys(JSON.parse(text))).toEqual(Object.keys(LINK));
  expect(readLink()).toEqual(LINK);
});
test("signedIn() follows the link record and runs nothing", () => {
  const d = deps([]); const a = createGeminiAuth(d);
  expect(a.signedIn()).toBe(false); writeLink(LINK); expect(a.signedIn()).toBe(true);
  removeLink(); expect(a.signedIn()).toBe(false); expect(d.calls).toEqual([]);
});
test("forget() drops the memoized login, and a refresh in flight does not bring it back", async () => {
  writeLink(LINK);
  const d = deps([ok(item("gg-old", 3600e3)), ok(item("gg-new", 3600e3))]); const a = createGeminiAuth(d);
  expect(await a.token()).toBe("gg-old"); a.forget(); expect(await a.token()).toBe("gg-new");
  const d2 = deps([ok(item("gg-1", 240e3)), ok(""), ok(item("gg-2", 3600e3)), ok(item("gg-3", 3600e3))], { slowAgyMs: 30 }); const b = createGeminiAuth(d2);
  const pending = b.token(); await Bun.sleep(5); b.forget();
  expect(await pending).toBe("gg-2");                                           // the caller that asked still gets its answer
  expect(await b.token()).toBe("gg-3");                                         // but it is not memoized for later ones
});
test("forget() leaves an agy models in flight alone: a login right after it joins that run", async () => {
  writeLink(LINK);
  // the fake answers agy after its delay, so the second keyring read is answered before agy's result
  const d = deps([ok(item("gg-1", 240e3)), ok(item("gg-1", 240e3)), ok(""), ok(item("gg-2", 3600e3)), ok(item("gg-2", 3600e3))], { slowAgyMs: 50 });
  const a = createGeminiAuth(d);
  const first = a.token(); await Bun.sleep(10); a.forget();
  const second = a.token();
  expect(await Promise.all([first, second])).toEqual(["gg-2", "gg-2"]);
  expect(d.calls.filter(c => c[0] === "agy").length).toBe(1);
});
test("the default instance is built on first use, forgets, and is dropped by _resetGeminiAuth", async () => {
  expect(typeof geminiAuth.token).toBe("function");
  for (const m of ["token", "refresh", "wire", "login", "signedIn", "forget"]) expect(typeof geminiAuth[m]).toBe("function");
  expect(await geminiAuth.token()).toBeNull();
  expect(geminiAuth.signedIn()).toBe(false); expect(geminiAuth.wire()).toEqual({});
  geminiAuth.forget(); _resetGeminiAuth();
});
test("with the fake provider on, unset program overrides never reach the real programs", async () => {
  const saved = { MEOWCODE_SECRET_TOOL: process.env.MEOWCODE_SECRET_TOOL, MEOWCODE_AGY: process.env.MEOWCODE_AGY, MEOWCODE_FAKE_PROVIDER: process.env.MEOWCODE_FAKE_PROVIDER, MEOWCODE_TEST: process.env.MEOWCODE_TEST };
  delete process.env.MEOWCODE_SECRET_TOOL; delete process.env.MEOWCODE_AGY;
  try {
    expect(defaultGeminiDeps().programs).toEqual(MISSING_PROGRAM);
    writeLink(LINK); expect((await createGeminiAuth(defaultGeminiDeps()).token().catch(e => e)).kind).toBe("keyring_missing");
    expect(defaultGeminiDeps().which("agy")).toBeNull();
    // the test mark alone guards the same way (controller ruling I4)
    delete process.env.MEOWCODE_FAKE_PROVIDER; process.env.MEOWCODE_TEST = "1";
    expect(defaultGeminiDeps().programs).toEqual(MISSING_PROGRAM);
    process.env.MEOWCODE_SECRET_TOOL = "/tmp/st"; process.env.MEOWCODE_AGY = "/tmp/agy";
    expect(defaultGeminiDeps().programs).toEqual({ "secret-tool": "/tmp/st", agy: "/tmp/agy" });
    process.env.MEOWCODE_FAKE_PROVIDER = saved.MEOWCODE_FAKE_PROVIDER; delete process.env.MEOWCODE_TEST;
    expect(defaultGeminiDeps().programs).toEqual({ "secret-tool": "/tmp/st", agy: "/tmp/agy" });
    // neither mark: the real names, and the overrides are ignored (only resolved, never run here)
    delete process.env.MEOWCODE_FAKE_PROVIDER;
    expect(defaultGeminiDeps().programs).toEqual({ "secret-tool": "secret-tool", agy: "agy" });
  } finally { restoreEnv(saved); }
});
test("the default run: secret-tool's output and exit code, an absent program, and a program that cannot start", async () => {
  const saved = { MEOWCODE_SECRET_TOOL: process.env.MEOWCODE_SECRET_TOOL, MEOWCODE_AGY: process.env.MEOWCODE_AGY };
  const made = []; const script = (name, body) => { const f = tempScript(name, body); made.push(path.dirname(f)); return f; };
  try {
    process.env.MEOWCODE_SECRET_TOOL = script("secret-tool", '#!/bin/sh\nprintf \'%s\' "$*"\necho oops >&2\nexit 3\n');
    expect(await defaultGeminiDeps().run("secret-tool", KEYRING_ARGS, { timeoutMs: 5000 }))
      .toMatchObject({ code: 3, stdout: KEYRING_ARGS.join(" "), stderr: "oops\n", timedOut: false, missing: false });
    process.env.MEOWCODE_AGY = script("agy", "#!/bin/sh\necho noisy\nexit 0\n");
    expect(await defaultGeminiDeps().run("agy", ["models"], { timeoutMs: 5000 })).toMatchObject({ code: 0, stdout: "", stderr: "", timedOut: false });
    // asking to read agy's output works for `--version` only: a refresh's output is never kept
    expect(await defaultGeminiDeps().run("agy", ["models"], { timeoutMs: 5000, readOutput: true })).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect((await defaultGeminiDeps().run("agy", ["--version"], { timeoutMs: 5000, readOutput: true })).stdout).toBe("noisy\n");
    expect(defaultGeminiDeps().which("agy")).toBe(process.env.MEOWCODE_AGY);
    process.env.MEOWCODE_AGY = path.join(os.tmpdir(), "meowcode-no-such-dir", "agy");
    expect(await defaultGeminiDeps().run("agy", ["models"], { timeoutMs: 5000 })).toMatchObject({ missing: true });
    const notExec = script("agy", "#!/bin/sh\nexit 0\n"); fs.chmodSync(notExec, 0o644); process.env.MEOWCODE_AGY = notExec;
    expect((await defaultGeminiDeps().run("agy", ["models"], { timeoutMs: 5000 })).spawnError).toBe("EACCES");
  } finally { restoreEnv(saved); for (const d of made) fs.rmSync(d, { recursive: true, force: true }); }
});
// Whether process group `pgid` is gone (kill -0 says ESRCH), polled for up to `withinMs`.
async function groupGone(pgid, withinMs) {
  const until = Date.now() + withinMs;
  for (;;) {
    try { process.kill(-pgid, 0); } catch (e) { if (e.code === "ESRCH") return true; throw e; }
    if (Date.now() >= until) return false;
    await Bun.sleep(50);
  }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { if (e.code === "ESRCH") return false; throw e; } };
// A program whose helper ignores SIGTERM and writes its pid to a file beside the script.
const stubbornScript = (name) => {
  const file = tempScript(name, "");
  const pidFile = path.join(path.dirname(file), "helper.pid");
  fs.writeFileSync(file, `#!/bin/sh\n(trap '' TERM; exec sleep 30) &\necho $! > '${pidFile}'\nsleep 30\n`, { mode: 0o755 });
  return { file, helperPid: () => Number(fs.readFileSync(pidFile, "utf8").trim()) };
};

test("a child that never closes its pipes still times out at the limit", async () => {   // Review Focus 1
  const script = tempScript("agy", "#!/bin/sh\n(sleep 30) &\nsleep 30\n");
  const saved = process.env.MEOWCODE_AGY; process.env.MEOWCODE_AGY = script;
  try {
    const t0 = Date.now(); const r = await defaultGeminiDeps().run("agy", ["models"], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true); expect(Date.now() - t0).toBeLessThan(3000);
    expect(await groupGone(r.pid, KILL_GRACE_MS + 1000)).toBe(true);
  } finally { restoreEnv({ MEOWCODE_AGY: saved }); fs.rmSync(path.dirname(script), { recursive: true, force: true }); }
});
test("a secret-tool whose helper keeps its pipes open still times out at the limit", async () => {
  const saved = process.env.MEOWCODE_SECRET_TOOL;
  const script = tempScript("secret-tool", "#!/bin/sh\n(sleep 30) &\necho partial\nexit 0\n");
  process.env.MEOWCODE_SECRET_TOOL = script;
  try {
    const t0 = Date.now(); const r = await defaultGeminiDeps().run("secret-tool", KEYRING_ARGS, { timeoutMs: 300 });
    expect(r.timedOut).toBe(true); expect(Date.now() - t0).toBeLessThan(3000);
    expect(await groupGone(r.pid, KILL_GRACE_MS + 1000)).toBe(true);
  } finally { restoreEnv({ MEOWCODE_SECRET_TOOL: saved }); fs.rmSync(path.dirname(script), { recursive: true, force: true }); }
});
test("a timed-out program's helper that ignores SIGTERM is killed with its group after the grace", async () => {
  const { file, helperPid } = stubbornScript("agy");
  const saved = process.env.MEOWCODE_AGY; process.env.MEOWCODE_AGY = file;
  try {
    const r = await defaultGeminiDeps().run("agy", ["models"], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    const helper = helperPid();
    expect(alive(helper)).toBe(true);                                             // SIGTERM alone did not end it
    await Bun.sleep(KILL_GRACE_MS + 300);
    expect(() => process.kill(helper, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(await groupGone(r.pid, 0)).toBe(true);
  } finally { restoreEnv({ MEOWCODE_AGY: saved }); fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});
test("a process that exits before the grace ends still kills a timed-out group on its way out", async () => {
  const { file, helperPid } = stubbornScript("agy");
  const mod = new URL("../customize/added/src/meow-gemini-auth.js", import.meta.url).pathname;
  const code = `const m = await import(${JSON.stringify(mod)}); const r = await m.defaultGeminiDeps().run("agy", ["models"], { timeoutMs: 300 }); console.log(JSON.stringify(r)); process.exit(0);`;
  try {
    const proc = Bun.spawn(["bun", "-e", code], { env: { ...process.env, MEOWCODE_AGY: file }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, , status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect([status, JSON.parse(out).timedOut]).toEqual([0, true]);
    const helper = helperPid();
    const until = Date.now() + KILL_GRACE_MS / 2;                                 // well before the grace would have ended
    while (alive(helper) && Date.now() < until) await Bun.sleep(50);
    expect(alive(helper)).toBe(false);
  } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});

// Controller ruling 120: a secret-tool still running when the process exits (waiting on an unlock
// prompt) is ended with its group, so the prompt does not outlive Meowcode.
test("a process that exits while secret-tool runs ends its group on the way out", async () => {
  const { file, helperPid } = stubbornScript("secret-tool");
  const pidFile = path.join(path.dirname(file), "helper.pid");
  // the script itself traps nothing: SIGTERM to the group ends it and its sleeping child
  fs.writeFileSync(file, `#!/bin/sh\n(exec sleep 30) &\necho $! > '${pidFile}'\nsleep 30\n`, { mode: 0o755 });
  const mod = new URL("../customize/added/src/meow-gemini-auth.js", import.meta.url).pathname;
  const code = `const m = await import(${JSON.stringify(mod)}); m.defaultGeminiDeps().run("secret-tool", ["lookup"], { timeoutMs: 30000 });
const fs = await import("node:fs"); while (!fs.existsSync(${JSON.stringify(pidFile)})) await Bun.sleep(20); console.log("started"); process.exit(0);`;
  try {
    const proc = Bun.spawn(["bun", "-e", code], { env: { ...process.env, MEOWCODE_SECRET_TOOL: file }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect([status, out.trim()], err).toEqual([0, "started"]);
    const helper = helperPid();
    const until = Date.now() + 2000;
    while (alive(helper) && Date.now() < until) await Bun.sleep(50);
    expect(alive(helper)).toBe(false);
  } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});
test("a secret-tool that finished is not signalled at exit", async () => {
  const script = tempScript("secret-tool", "#!/bin/sh\necho '{}'\n");
  const mod = new URL("../customize/added/src/meow-gemini-auth.js", import.meta.url).pathname;
  // after the run, the pid is gone from the tracked set: a kill of it at exit would throw nothing
  // visible, so the child reports the set's size through the test hook instead
  const code = `const m = await import(${JSON.stringify(mod)}); await m.defaultGeminiDeps().run("secret-tool", ["lookup"], { timeoutMs: 5000 }); console.log(m._runningGroups()); process.exit(0);`;
  try {
    const proc = Bun.spawn(["bun", "-e", code], { env: { ...process.env, MEOWCODE_SECRET_TOOL: script }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect([status, out.trim()], err).toEqual([0, "0"]);
  } finally { fs.rmSync(path.dirname(script), { recursive: true, force: true }); }
});
test("the default instance logs through the log the composition root installs", () => {
  const lines = [];
  try {
    expect(() => defaultGeminiDeps().log("before")).not.toThrow();                 // no log installed: nothing
    setGeminiAuthLog((line) => lines.push(line));
    defaultGeminiDeps().log("one");
    setGeminiAuthLog(null);
    defaultGeminiDeps().log("after");
    expect(lines).toEqual(["one"]);
  } finally { setGeminiAuthLog(null); }
});
