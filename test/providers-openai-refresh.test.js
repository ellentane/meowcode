import "./support/openai-env.js";
// Refresh, locking and sign-out against the local fake (test/support/fake-openai.js): only on
// demand, single-flight in a process, serialized across processes by the token file's lock, the
// rotated pair saved before anything else, and only the terminal codes clearing credentials.
// The cross-process cases run real processes (test/support/openai-refresh-child.js) with
// upstream's own lock and exit cleanup from the built tree. Nothing here reaches the real OpenAI
// or the real config directory.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLIENT, cleanProviders, configDir, dirLock, seedOpenAI } from "./support/openai-env.js";
import { startFakeOpenAI } from "./support/fake-openai.js";
import {
  EXPIRY_SKEW_S, LOCK_OPTIONS, ProviderAuthError, REFRESH_AHEAD_S, REFRESH_WAIT_MS, TERMINAL_REFRESH_CODES,
  REFRESH_POST_DEADLINE_MS, createOpenAIAuth, discover, lockOptions, logout, providersDir, readStore, tokenFile, writeStore,
} from "../customize/added/src/meow-openai-auth.js";

let fake, clock;
const saved = {};
const s = (ms) => Math.floor(ms / 1000);
const auth = (over = {}) => createOpenAIAuth({ fetchImpl: fetch, lock: dirLock, now: () => clock, ...over });
const until = async (ok, ms = 10_000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error("timed out waiting"); await Bun.sleep(10); } };
const isRefreshPost = (init) => String(init?.body ?? "").includes("grant_type=refresh_token");
// The seeded token file copied into providers/held/: writeStore re-opens providers/ itself to 0700,
// so a save is made to fail by making this directory read-only instead.
const heldFile = () => {
  const file = path.join(providersDir(), "held", "openai.json");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.copyFileSync(tokenFile(), file);
  return file;
};
// A fetch that makes the token file's directory read-only once OpenAI has answered the first refresh.
const breakingSave = (file) => {
  let broke = false;
  return async (u, i) => { const res = await fetch(u, i); if (isRefreshPost(i) && !broke) { broke = true; fs.chmodSync(path.dirname(file), 0o500); } return res; };
};

beforeAll(async () => {
  fake = await startFakeOpenAI();
  for (const k of ["MEOWCODE_OPENAI_AUTH_BASE", "MEOWCODE_OPENAI_API_BASE"]) saved[k] = process.env[k];
  process.env.MEOWCODE_OPENAI_AUTH_BASE = fake.authBase;
  process.env.MEOWCODE_OPENAI_API_BASE = fake.apiBase;
});
afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await fake.close();
});
beforeEach(() => { cleanProviders(); fake.reset(); clock = Date.now(); seedOpenAI(configDir); });
afterEach(() => { cleanProviders(); });

test("the constants", () => {
  expect([REFRESH_AHEAD_S, EXPIRY_SKEW_S, REFRESH_WAIT_MS]).toEqual([300, 60, 30000]);
  expect([...TERMINAL_REFRESH_CODES].sort()).toEqual(["invalid_grant", "invalid_refresh_token", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused", "token_expired"]);
  const { onCompromised, ...rest } = lockOptions();
  expect(rest).toEqual({ realpath: false, stale: 30000, retries: { retries: 20, factor: 1, minTimeout: 500, maxTimeout: 500 } });
  expect(typeof onCompromised).toBe("function"); expect(LOCK_OPTIONS).toMatchObject(rest);
});

test("the token file is found where the config directory is now, not where it was at creation", async () => {
  // the process's auth is made when the composition root is imported, possibly before a test
  // file (or anything else) points CLAUDE_CONFIG_DIR somewhere else
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-openai-moved-"));
  const was = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = other;
  const a = auth();
  process.env.CLAUDE_CONFIG_DIR = was;
  try {
    expect(await a.token()).toBe("at-1");                                 // configDir's file, seeded by beforeEach
    seedOpenAI(configDir, { expiresAt: s(clock) + 10 });
    expect(await a.token()).toBe(fake.auth.tokens().access);              // a refresh saved there too
    expect(readStore(tokenFile()).accounts[CLIENT].access_token).toBe(fake.auth.tokens().access);
    expect(fs.existsSync(path.join(other, "providers"))).toBe(false);
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("a refresh keeps the token file it started with when the config directory moves mid-POST", async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-openai-moved-"));
  const was = process.env.CLAUDE_CONFIG_DIR;
  seedOpenAI(configDir, { expiresAt: s(clock) + 10 });
  seedOpenAI(other, { accessToken: "at-B", refreshToken: "rt-B", expiresAt: s(clock) + 3600 });
  const fileA = tokenFile(), fileB = path.join(other, "providers", "openai.json");
  const bytesB = fs.readFileSync(fileB, "utf8");
  fake.auth.refreshDelayMs(300);
  const a = auth();
  try {
    const flightA = a.refresh();
    await until(() => fake.requests("token").length === 1);               // A's POST is out
    process.env.CLAUDE_CONFIG_DIR = other;
    const flightB = a.refresh("at-elsewhere");                            // B's own flight: B's token is fresh, so no POST
    expect(flightB).not.toBe(flightA);
    expect(await flightB).toBe(true);
    expect(await flightA).toBe(true);
    process.env.CLAUDE_CONFIG_DIR = was;
    expect(readStore(fileA).accounts[CLIENT]).toMatchObject({ access_token: fake.auth.tokens().access, refresh_token: fake.auth.tokens().refresh });
    expect(fs.readFileSync(fileB, "utf8")).toBe(bytesB);
    expect(fake.requests("token").length).toBe(1);
  } finally {
    process.env.CLAUDE_CONFIG_DIR = was;
    await a.settled();
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("token() keeps a fresh token and refreshes 5 minutes before expiry", async () => {
  seedOpenAI(configDir, { expiresAt: s(clock) + 301 }); expect(await auth().token()).toBe("at-1"); expect(fake.requests("token").length).toBe(0);
  clock += 2000; const t = await auth().token();                          // a new process's first due refresh
  expect(t).toBe(fake.auth.tokens().access); expect(fake.requests("token")[0].form).toEqual({ grant_type: "refresh_token", refresh_token: "rt-1", resource: "https://api.openai.com/v1", client_id: CLIENT });
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: t, refresh_token: fake.auth.tokens().refresh });   // rotated and stored at once
});
test("earliest_refresh_at holds a proactive refresh, never an expired token", async () => {
  seedOpenAI(configDir, { expiresAt: s(clock) + 100, earliestRefreshAt: s(clock) + 200 });
  expect(await auth().token()).toBe("at-1"); expect(fake.requests("token").length).toBe(0);
  clock += 150_000; expect(await auth().token()).not.toBe("at-1");
});
test("earliest_refresh_at never holds a refresh the caller asks for (a 401)", async () => {
  seedOpenAI(configDir, { expiresAt: s(clock) + 100, earliestRefreshAt: s(clock) + 200 });
  const a = auth(); expect(await a.token()).toBe("at-1");
  expect(await a.refresh("at-1")).toBe(true); expect(fake.requests("token").length).toBe(1);
  expect(await a.token()).toBe(fake.auth.tokens().access);
});
test("the refresh writes every field it owns, and keeps the rest of the record", async () => {
  seedOpenAI(configDir, { expiresAt: s(clock) + 10 }); const before = readStore();
  const t = await auth().token();
  const rec = readStore().accounts[CLIENT];
  expect(rec).toMatchObject({ access_token: t, refresh_token: fake.auth.tokens().refresh, id_token: expect.stringMatching(/^ey/), expires_in: 3600,
    expires_at: s(clock) + 3600, earliest_refresh_at: expect.any(Number), scopes: before.accounts[CLIENT].scopes, saved_at: new Date(clock).toISOString() });
  for (const k of ["issuer", "subject", "email", "client_id", "ext_agent_host_id", "token_type", "plan_usage_enabled", "previous_client_ids", "login_checks"]) expect(rec[k]).toEqual(before.accounts[CLIENT][k]);
  expect(readStore()).toMatchObject({ ext_agent_host_id: before.ext_agent_host_id, active_client_id: CLIENT, pending: before.pending });
});
test("a response without a new refresh token or ID token keeps the stored ones", async () => {
  fake.auth.failNextRefresh({ status: 200, json: { access_token: "at-2", expires_in: 1800 } });
  expect(await auth().refresh()).toBe(true);
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: "at-2", refresh_token: "rt-1", id_token: "idt-1", expires_in: 1800, expires_at: s(clock) + 1800, earliest_refresh_at: null });
});
test("nothing refreshes unless a token is asked for (ruling 14)", async () => {
  seedOpenAI(configDir, { expiresAt: s(clock) - 600 });
  const a = auth(); expect(a.signedIn()).toBe(true); expect(a.expired("at-1")).toBe(true);
  await Bun.sleep(50); await a.settled();
  expect(fake.requests("token").length).toBe(0); expect(readStore().accounts[CLIENT].refresh_token).toBe("rt-1");
});
test("single-flight: five concurrent refreshes make one request", async () => {
  fake.auth.refreshDelayMs(100); const a = auth(); await a.token();
  expect(await Promise.all([1, 2, 3, 4, 5].map(() => a.refresh()))).toEqual([true, true, true, true, true]); expect(fake.requests("token").length).toBe(1);
});
test("single-flight: concurrent token() calls on a due token share one refresh and agree", async () => {
  seedOpenAI(configDir, { expiresAt: s(clock) + 10 }); fake.auth.refreshDelayMs(100);
  let locks = 0; const a = auth({ lock: (file, o) => (locks++, dirLock(file, o)) });
  const got = await Promise.all([1, 2, 3, 4, 5].map(() => a.token()));
  expect(new Set(got)).toEqual(new Set([fake.auth.tokens().access])); expect(fake.requests("token").length).toBe(1);
  expect(locks).toBe(1);                                                // joined in the process, not serialized by the lock
});
test("another process already refreshed: no request; a token that is itself due doesn't count", async () => {
  const a = auth(); await a.token(); const st = readStore(); st.accounts[CLIENT].access_token = "at-other"; st.accounts[CLIENT].expires_at = s(clock) + 3600; writeStore(st);
  expect(await a.refresh("at-1")).toBe(true); expect(fake.requests("token").length).toBe(0); expect(await a.token()).toBe("at-other");
  const st2 = readStore(); st2.accounts[CLIENT].access_token = "at-due"; st2.accounts[CLIENT].expires_at = s(clock) + 100; writeStore(st2);
  expect(await a.refresh("at-other")).toBe(true); expect(fake.requests("token").length).toBe(1);
});
test("terminal codes clear the tokens and resolve false", async () => {
  for (const code of ["invalid_grant", "refresh_token_reused", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated"]) {
    seedOpenAI(configDir); fake.auth.failNextRefresh(code); const a = auth(); await a.token();
    expect(await a.refresh()).toBe(false);
    expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: null, refresh_token: null, id_token: null, client_id: CLIENT });
    expect(await a.token()).toBeNull();
  }
});
test("a terminal code is read from each error shape, on a 400 or a 401", async () => {
  for (const json of [{ error: { code: "refresh_token_reused", message: "x" } }, { error_code: "invalid_grant" }, { code: "token_expired" }]) {
    for (const status of [400, 401]) {
      seedOpenAI(configDir); fake.auth.failNextRefresh({ status, json });
      expect(await auth().refresh()).toBe(false); expect(readStore().accounts[CLIENT].refresh_token).toBeNull();
    }
  }
});
test("a terminal code on a 2xx or a 5xx clears nothing", async () => {
  for (const status of [200, 500, 503]) {
    seedOpenAI(configDir); fake.auth.failNextRefresh({ status, json: { error: "invalid_grant" } });
    await expect(auth().refresh()).rejects.toMatchObject({ failure: { kind: "retryable" } });
    expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: "at-1", refresh_token: "rt-1", id_token: "idt-1" });
  }
});
test("an unknown 4xx code stops the turn and clears nothing", async () => {
  fake.auth.failNextRefresh({ status: 400, json: { error: "invalid_request" } });
  await expect(auth().refresh()).rejects.toMatchObject({ failure: { kind: "terminal", message: "couldn't refresh the ChatGPT sign-in (HTTP 400 invalid_request)" } });
  fake.auth.failNextRefresh({ status: 429, json: { error: { code: "rate_limited" } } });
  await expect(auth().refresh()).rejects.toMatchObject({ failure: { kind: "retryable" } });
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: "at-1", refresh_token: "rt-1" });
});
test("invalid_client clears the registration too", async () => {
  fake.auth.failNextRefresh("invalid_client"); const a = auth(); await a.token();
  expect(await a.refresh()).toBe(false); expect(readStore()).toMatchObject({ active_client_id: null, accounts: {} });
  expect(Object.keys(readStore().accounts)).toEqual([]); expect(readStore().ext_agent_host_id).toMatch(/^urn:uuid:/);
});
test("network failures and 5xx never clear tokens", async () => {
  for (const f of ["network", 503, "not-json"]) {
    seedOpenAI(configDir); fake.auth.failNextRefresh(f); const a = auth(); await a.token();
    await expect(a.refresh()).rejects.toMatchObject({ failure: { kind: "retryable", message: expect.stringMatching(/^couldn't refresh the ChatGPT sign-in \(/) } });
    expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: "at-1", refresh_token: "rt-1" });
  }
  seedOpenAI(configDir, { expiresAt: s(clock) + 100 }); fake.auth.failNextRefresh("network"); expect(await auth().token()).toBe("at-1");   // still valid: used
  seedOpenAI(configDir, { expiresAt: s(clock) - 1 }); fake.auth.failNextRefresh("network"); await expect(auth().token()).rejects.toBeInstanceOf(ProviderAuthError);
});
test("a 2xx without an access token clears nothing", async () => {
  fake.auth.failNextRefresh({ status: 200, json: { refresh_token: "rt-x" } });
  await expect(auth().refresh()).rejects.toMatchObject({ failure: { kind: "retryable" } });
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: "at-1", refresh_token: "rt-1" });
});
test("a lock that can't be taken: retryable, nothing sent, a still-valid token used", async () => {
  const busy = async () => { throw Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" }); };
  await expect(auth({ lock: busy }).refresh()).rejects.toMatchObject({ failure: { kind: "retryable", message: expect.stringMatching(/^couldn't refresh the ChatGPT sign-in \(.*lock/) } });
  seedOpenAI(configDir, { expiresAt: s(clock) + 100 }); expect(await auth({ lock: busy }).token()).toBe("at-1");
  seedOpenAI(configDir, { expiresAt: s(clock) - 1 }); await expect(auth({ lock: busy }).token()).rejects.toBeInstanceOf(ProviderAuthError);
  expect(fake.requests("token").length).toBe(0); expect(readStore().accounts[CLIENT].refresh_token).toBe("rt-1");
});
test("a terminal answer after another holder saved newer tokens clears nothing", async () => {
  // a lock taken over as stale (a laptop asleep mid-refresh): the other holder saves while this POST is out
  const sneak = async (u, i) => {
    if (isRefreshPost(i)) {
      const st = readStore(); Object.assign(st.accounts[CLIENT], { access_token: "at-9", refresh_token: "rt-9", expires_at: s(clock) + 3600 }); writeStore(st);
    }
    return fetch(u, i);
  };
  fake.auth.failNextRefresh("refresh_token_reused");
  const a = auth({ fetchImpl: sneak });
  expect(await a.refresh()).toBe(true);
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: "at-9", refresh_token: "rt-9" }); expect(await a.token()).toBe("at-9");
  seedOpenAI(configDir); fake.auth.failNextRefresh("invalid_client");
  expect(await auth({ fetchImpl: sneak }).refresh()).toBe(true); expect(readStore()).toMatchObject({ active_client_id: CLIENT, accounts: { [CLIENT]: { refresh_token: "rt-9" } } });
});
test("expired()", () => {
  seedOpenAI(configDir, { expiresAt: s(clock) - 1 }); expect(auth().expired("at-1")).toBe(true);
  seedOpenAI(configDir, { expiresAt: s(clock) + 120 }); expect(auth().expired("at-1")).toBe(false); expect(auth().expired("at-other")).toBe(true);   // not the active token
  seedOpenAI(configDir, { expiresAt: s(clock) + 30 }); expect(auth().expired("at-1")).toBe(true);                                             // inside the skew
  seedOpenAI(configDir, { signedIn: false }); expect(auth().expired("at-1")).toBe(true);
});
test("the refresh POST carries only its deadline's signal and is held for exit while in flight", async () => {   // Review Focus 1, ruling 36
  const seen = [], held = []; let released = 0;
  const a = auth({ fetchImpl: (u, i) => (seen.push(i ?? {}), fetch(u, i)), holdExit: (p) => (held.push(p), () => released++) });
  seedOpenAI(configDir, { expiresAt: s(clock) + 10 }); fake.auth.refreshDelayMs(100);
  await a.token();
  const post = seen.find((i) => String(i.body ?? "").includes("grant_type=refresh_token"));
  expect(post.signal).toBeInstanceOf(AbortSignal); expect(post.signal.aborted).toBe(false);   // a token() caller has no way to abort it
  expect([held.length, released]).toEqual([1, 1]);
});
test("the promise held for exit settles after the save, and never rejects", async () => {
  const held = []; let savedWhenReleased = null;
  const a = auth({ holdExit: (p) => (held.push(p), () => { savedWhenReleased = readStore().accounts[CLIENT].refresh_token; }) });
  fake.auth.refreshDelayMs(100); const r = a.refresh(); await until(() => held.length === 1);
  await held[0];
  expect(readStore().accounts[CLIENT].refresh_token).toBe(fake.auth.tokens().refresh); expect(savedWhenReleased).toBe(fake.auth.tokens().refresh); expect(await r).toBe(true);
  fake.auth.failNextRefresh(503); const failing = auth({ holdExit: (p) => (held.push(p), () => {}) }).refresh();
  await expect(failing).rejects.toBeInstanceOf(ProviderAuthError); await expect(held[1]).resolves.toBeUndefined();
});
test("Esc during a refresh ends only the wait: the refresh completes and saves", async () => {   // Review Focus 1
  seedOpenAI(configDir, { expiresAt: s(clock) + 10 }); fake.auth.refreshDelayMs(200);
  const a = auth(), esc = new AbortController();
  const wait = Promise.race([a.token(), new Promise((_, reject) => esc.signal.addEventListener("abort", () => reject(new Error("aborted by Esc"))))]);
  await Bun.sleep(50); esc.abort();
  await expect(wait).rejects.toThrow("aborted by Esc");
  expect(readStore().accounts[CLIENT].refresh_token).toBe("rt-1");     // still in flight
  await a.settled();
  expect(fake.requests("token").length).toBe(1);
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: fake.auth.tokens().access, refresh_token: fake.auth.tokens().refresh });
});
test("a shutdown that begins while the refresh waits for the lock sends no token request (ruling 35)", async () => {
  seedOpenAI(configDir, { expiresAt: s(clock) + 60 }); const before = fs.readFileSync(tokenFile(), "utf8");
  let exiting = false, letIn; const gate = new Promise((r) => { letIn = r; });
  const a = auth({ lock: async (file, o) => { await gate; return dirLock(file, o); }, exiting: () => exiting });
  const r = a.refresh(); r.catch(() => {});
  await Bun.sleep(20); exiting = true; letIn();
  await expect(r).rejects.toMatchObject({ failure: { kind: "retryable", message: "couldn't refresh the ChatGPT sign-in (the process is exiting)" } });
  expect(fake.requests("token").length).toBe(0); expect(fs.readFileSync(tokenFile(), "utf8")).toBe(before);
  expect(fs.existsSync(`${tokenFile()}.lock`)).toBe(false);                  // released
  expect(await a.token()).toBe("at-1");                                       // still valid: used, and still nothing sent
  expect(fake.requests("token").length).toBe(0);
});
test("a shutdown that begins while the refresh waits for discovery sends no token request (ruling 35)", async () => {
  seedOpenAI(configDir, { expiresAt: s(clock) - 1 }); const before = fs.readFileSync(tokenFile(), "utf8");
  let open; const gate = new Promise((r) => { open = r; });
  discover({ fresh: true, fetchImpl: (u, i) => gate.then(() => fetch(u, i)) });   // a discovery still out when the refresh starts
  let exiting = false; const a = auth({ exiting: () => exiting });
  const t = a.token(); t.catch(() => {});
  await Bun.sleep(20); exiting = true; open();
  await expect(t).rejects.toMatchObject({ failure: { kind: "retryable", message: "couldn't refresh the ChatGPT sign-in (the process is exiting)" } });
  expect(fake.requests("token").length).toBe(0); expect(fs.readFileSync(tokenFile(), "utf8")).toBe(before);
  expect(fs.existsSync(`${tokenFile()}.lock`)).toBe(false);
});
test("token() waits at most REFRESH_WAIT_MS; the refresh goes on and saves", async () => {
  await discover({ fetchImpl: fetch });                                 // discovery cached before the clock is faked
  let answer; const slow = (u, i) => (isRefreshPost(i) ? new Promise((r) => { answer = r; }) : fetch(u, i));
  const respond = () => answer(new Response(JSON.stringify({ access_token: "at-slow", refresh_token: "rt-slow", expires_in: 3600 }), { status: 200 }));
  for (const [expiresAt, outcome] of [[s(clock) + 100, "valid"], [s(clock) - 1, "expired"]]) {
    seedOpenAI(configDir, { expiresAt }); answer = null;
    const a = auth({ fetchImpl: slow });
    jest.useFakeTimers();
    try {
      const t = a.token(); t.catch(() => {});
      for (let i = 0; i < 1000 && !answer; i++) await Promise.resolve();
      expect(typeof answer).toBe("function");                           // the POST is out
      jest.advanceTimersByTime(REFRESH_WAIT_MS);
      if (outcome === "valid") expect(await t).toBe("at-1");
      else await expect(t).rejects.toMatchObject({ failure: { kind: "retryable", message: "couldn't refresh the ChatGPT sign-in (timed out)" } });
    } finally { jest.useRealTimers(); }
    respond(); await a.settled();
    expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: "at-slow", refresh_token: "rt-slow" });
  }
});
test("a token request that never answers ends at the deadline: tokens kept, lock released, the next refresh works (ruling 36)", async () => {
  expect(REFRESH_POST_DEADLINE_MS).toBe(60000);
  fake.auth.failNextRefresh("hang");
  const logged = [], a = auth({ timeScale: 0.002, log: (m) => logged.push(m) });   // 60 s scaled to 120 ms
  const started = Date.now();
  await expect(a.refresh()).rejects.toMatchObject({ failure: { kind: "retryable", message: "couldn't refresh the ChatGPT sign-in (no answer in 60 s)" } });
  expect(Date.now() - started).toBeLessThan(5000);
  expect(fs.existsSync(`${tokenFile()}.lock`)).toBe(false);
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: "at-1", refresh_token: "rt-1", id_token: "idt-1" });
  await until(() => fake.requests("token")[0].dropped === true);           // the hung request was aborted, not left open
  expect(await a.refresh()).toBe(true);                                     // the single-flight ended with it
  expect(fake.requests("token").length).toBe(2);
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: fake.auth.tokens().access, refresh_token: fake.auth.tokens().refresh });
  expect(logged.join("\n")).toMatch(/no answer in 60 s/);
});
test("a reply that never comes after OpenAI rotated: the deadline ends it and the next refresh learns the token was spent", async () => {
  // the same unavoidable case as a crash before the save: the new pair existed only in the lost reply
  seedOpenAI(configDir, { expiresAt: s(clock) + 60 }); fake.auth.holdRefreshReplyMs(5000);
  const a = auth({ timeScale: 0.002 });
  expect(await a.token()).toBe("at-1");                                     // still valid: used after the deadline
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: "at-1", refresh_token: "rt-1" });
  fake.auth.holdRefreshReplyMs(0);
  expect(await a.refresh()).toBe(false);                                    // rt-1 was spent: refresh_token_reused
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: null, refresh_token: null });
});
test("a save that fails keeps the rotated pair and saves it before any new request", async () => {
  // the token file's directory turns read-only once OpenAI has answered: the save fails after the rotation
  const file = heldFile(), logged = [];
  const a = auth({ file, fetchImpl: breakingSave(file), log: (m) => logged.push(m) });
  try {
    await expect(a.refresh()).rejects.toMatchObject({ failure: { kind: "retryable", message: expect.stringMatching(/^couldn't refresh the ChatGPT sign-in \(couldn't save/) } });
  } finally { fs.chmodSync(path.dirname(file), 0o700); }
  fs.rmSync(`${file}.lock`, { recursive: true, force: true });         // its release failed in the read-only directory
  const rotated = fake.auth.tokens();
  expect(readStore(file).accounts[CLIENT].refresh_token).toBe("rt-1"); // rt-1 is spent at OpenAI now
  expect(await a.refresh()).toBe(true);                                 // saved from memory, no second POST of the spent token
  expect(fake.requests("token").length).toBe(1);
  expect(readStore(file).accounts[CLIENT]).toMatchObject({ access_token: rotated.access, refresh_token: rotated.refresh });
  expect(logged.join("\n")).toMatch(/couldn't be saved/);
});
test("a held rotation the file has moved past is dropped, never written over it", async () => {
  const file = heldFile(), a = auth({ file, fetchImpl: breakingSave(file) });
  try { await expect(a.refresh()).rejects.toBeInstanceOf(ProviderAuthError); } finally { fs.chmodSync(path.dirname(file), 0o700); }
  fs.rmSync(`${file}.lock`, { recursive: true, force: true });
  seedOpenAI(configDir, { accessToken: "at-new", refreshToken: "rt-new", expiresAt: s(clock) + 100 }); fs.copyFileSync(tokenFile(), file);   // a new sign-in meanwhile
  fake.auth.failNextRefresh({ status: 200, json: { access_token: "at-3", refresh_token: "rt-3", expires_in: 3600 } });
  expect(await a.refresh("at-new")).toBe(true);
  expect(readStore(file).accounts[CLIENT]).toMatchObject({ access_token: "at-3", refresh_token: "rt-3" });
  expect(fake.requests("token").at(-1).form.refresh_token).toBe("rt-new");
});
test("a lock release that fails never turns a saved refresh into a failure", async () => {
  const logged = [];
  const lock = async (file) => { const release = await dirLock(file); return async () => { release(); throw Object.assign(new Error("Lock is already released"), { code: "ERELEASED" }); }; };
  expect(await auth({ lock, log: (m) => logged.push(m) }).refresh()).toBe(true);
  expect(readStore().accounts[CLIENT].refresh_token).toBe(fake.auth.tokens().refresh); expect(logged.join("\n")).toMatch(/ERELEASED|already released/);
});
test("the refresh takes its lock with lockOptions wired to the log", async () => {
  const logged = []; let opts = null;
  await auth({ lock: (file, o) => ((opts = o), dirLock(file)), log: (m) => logged.push(m) }).refresh();
  expect(opts).toMatchObject({ realpath: false, stale: 30000 }); opts.onCompromised(new Error("mtime changed"));
  expect(logged).toContain("openai token lock compromised: mtime changed");
});
test("lockOptions: a compromised lock is logged, never thrown", () => {
  const logged = []; expect(() => lockOptions((m) => logged.push(m)).onCompromised(new Error("mtime changed"))).not.toThrow();
  expect(logged).toEqual(["openai token lock compromised: mtime changed"]);
  expect(() => lockOptions(() => { throw new Error("log down"); }).onCompromised(new Error("x"))).not.toThrow();
});
test("no token reaches the log", async () => {
  const logged = [], log = (m) => logged.push(String(m));
  seedOpenAI(configDir, { expiresAt: s(clock) + 10 }); await auth({ log }).token();
  const first = fake.auth.tokens();
  fake.auth.failNextRefresh(503); await auth({ log }).refresh().catch(() => {});
  fake.auth.failNextRefresh("refresh_token_reused"); await auth({ log }).refresh();
  seedOpenAI(configDir); await logout({ fetchImpl: fetch, lock: dirLock, now: () => clock, log }, { abort() {} });
  const text = logged.join("\n");
  for (const secret of ["at-1", "rt-1", "idt-1", first.access, first.refresh]) expect(text).not.toContain(secret);
  expect(logged.length).toBeGreaterThan(0);
});
test("logout takes the lock, then aborts, revokes, clears tokens and keeps the registration", async () => {
  const order = []; const lock = async (file) => { const release = await dirLock(file); order.push("lock"); return release; };
  const r = await logout({ fetchImpl: async (u, i) => (String(u).endsWith("/revoke") && order.push("revoke"), fetch(u, i)), lock, now: () => clock }, { abort: () => order.push("abort") });
  expect(order).toEqual(["lock", "abort", "revoke"]); expect(r).toEqual({ wasSignedIn: true, revoked: true });
  expect(fake.requests("revoke")[0].form).toEqual({ token: "rt-1", token_type_hint: "refresh_token", client_id: CLIENT });
  expect(readStore()).toMatchObject({ active_client_id: CLIENT, accounts: { [CLIENT]: { access_token: null, refresh_token: null, id_token: null, subject: "user-1" } } });
});
test("logout that cannot take the lock stops nothing, revokes nothing and rejects", async () => {   // finding 3
  const before = fs.readFileSync(tokenFile(), "utf8"); let aborted = 0;
  const busy = async () => { throw Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" }); };
  await expect(logout({ fetchImpl: fetch, lock: busy, now: () => clock }, { abort: () => { aborted += 1; } })).rejects.toThrow("already being held");
  expect(aborted).toBe(0); expect(fake.requests("revoke")).toEqual([]); expect(fs.readFileSync(tokenFile(), "utf8")).toBe(before);
});
test("logout when revocation fails still clears and says why", async () => {
  fake.auth.failNextRevoke(500);
  expect(await logout({ fetchImpl: fetch, lock: dirLock, now: () => clock }, { abort() {} })).toEqual({ wasSignedIn: true, revoked: false, why: "HTTP 500" });
  expect(readStore().accounts[CLIENT].refresh_token).toBeNull();
  expect(await logout({ fetchImpl: fetch, lock: dirLock, now: () => clock }, { abort() {} })).toEqual({ wasSignedIn: false, revoked: false });
  expect(fake.requests("revoke").length).toBe(1);
});
test("logout with OpenAI unreachable still clears and says why", async () => {
  const down = async (u, i) => { if (String(u).endsWith("/revoke")) throw new TypeError("connect ECONNREFUSED"); return fetch(u, i); };
  expect(await logout({ fetchImpl: down, lock: dirLock, now: () => clock }, { abort() {} })).toEqual({ wasSignedIn: true, revoked: false, why: "connect ECONNREFUSED" });
  expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: null, refresh_token: null, id_token: null, client_id: CLIENT });
});
test("logout keeps the host id, the pending client and every record's identity", async () => {
  const st = readStore(); st.pending = { client_id: "oaiapp_pending1", saved_at: "2026-12-01T00:00:00.000Z" }; writeStore(st);
  const before = readStore();
  await logout({ fetchImpl: fetch, lock: dirLock, now: () => clock }, { abort() {} });
  const after = readStore();
  expect(after).toMatchObject({ ext_agent_host_id: before.ext_agent_host_id, host_id_created_at: before.host_id_created_at, active_client_id: CLIENT, pending: before.pending });
  const { access_token, refresh_token, id_token, ...identity } = before.accounts[CLIENT];
  expect(after.accounts[CLIENT]).toMatchObject(identity);
});
test("logout with no token file writes none", async () => {
  cleanProviders();
  expect(await logout({ fetchImpl: fetch, lock: dirLock, now: () => clock }, { abort() {} })).toEqual({ wasSignedIn: false, revoked: false });
  expect(fs.existsSync(tokenFile())).toBe(false); expect(fake.requests("revoke").length).toBe(0);
});

describe.skipIf(!process.env.MEOWCODE_SRC)("across processes, with upstream's lock", () => {
  const spawned = [];
  const childWith = (env, ...extra) => {
    const p = Bun.spawn([process.execPath, "test/support/openai-refresh-child.js", configDir, fake.authBase, ...extra], { env: { ...process.env, MEOWCODE_OPENAI_API_BASE: fake.apiBase, ...env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    spawned.push(p);
    return p;
  };
  afterEach(async () => {   // a case that failed half way leaves no child behind
    for (const p of spawned.splice(0)) if (p.exitCode === null && p.signalCode === null) { p.kill("SIGKILL"); await p.exited; }
  });
  const child = (...extra) => childWith({}, ...extra);
  // The child's stderr as it arrives, read once per child, for its `child: ...` markers.
  const said = new WeakMap();
  const stderrOf = (p) => {
    if (!said.has(p)) {
      const box = { text: "" };
      said.set(p, box);
      (async () => { const dec = new TextDecoder(); for await (const chunk of p.stderr) box.text += dec.decode(chunk, { stream: true }); })().catch(() => {});
    }
    return said.get(p);
  };
  const hasSaid = (p, marker) => stderrOf(p).text.split("\n").includes(marker);
  const backdate = (p) => { const old = new Date(Date.now() - 60_000); fs.utimesSync(p, old, old); };
  test("two processes refreshing at once make one request", async () => {
    seedOpenAI(configDir, { expiresAt: Math.floor(Date.now() / 1000) + 10 }); fake.auth.refreshDelayMs(400);
    const out = await Promise.all([child(), child()].map(async (p) => JSON.parse(await new Response(p.stdout).text())));
    expect(fake.requests("token").length).toBe(1); expect(out[0].token).toBe(out[1].token); expect(readStore().accounts[CLIENT].refresh_token).toBe(fake.auth.tokens().refresh);
  }, 30000);
  test("a stale lock left by a killed process is taken over", async () => {
    seedOpenAI(configDir, { expiresAt: Math.floor(Date.now() / 1000) + 10 });
    fs.mkdirSync(`${tokenFile()}.lock`); const old = new Date(Date.now() - 60_000); fs.utimesSync(`${tokenFile()}.lock`, old, old);
    expect(JSON.parse(await new Response(child().stdout).text()).token).toBe(fake.auth.tokens().access);
  }, 30000);
  // ruling 35: a byte on the child's stdin starts upstream's shutdown (drainExitCleanup, then isCleanupDraining() is true)
  const shutdown = (p) => { p.stdin.write("x"); p.stdin.flush(); };
  // Finding 5: each case below drives the child from what the fake or the child has seen, never from
  // a fixed sleep, and holds the fake until the shutdown has begun, so it cannot pass without its case.
  test("a process exiting mid-refresh still stores the rotated token", async () => {   // Review Focus 1
    seedOpenAI(configDir, { expiresAt: Math.floor(Date.now() / 1000) + 10 });
    const release = fake.auth.gateRefresh();
    const p = child("--exit-on-stdin");
    await until(() => fake.requests("token").length === 1);                    // the POST is at OpenAI, not answered
    shutdown(p); await until(() => hasSaid(p, "child: shutdown"));              // the shutdown has begun ...
    expect(fake.auth.tokens().refresh).toBe("rt-1");                            // ... before OpenAI rotated
    release();
    const out = JSON.parse(await new Response(p.stdout).text());
    expect(await p.exited).toBe(0);
    expect(fake.requests("token").length).toBe(1); expect(fake.auth.tokens().refresh).not.toBe("rt-1");
    expect(out).toEqual({ token: fake.auth.tokens().access });
    await until(() => stderrOf(p).text.includes("child: drained"));
    expect(hasSaid(p, "child: drained by drain, token settled")).toBe(true);   // the drain itself waited for the refresh
    expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: fake.auth.tokens().access, refresh_token: fake.auth.tokens().refresh });
  }, 30000);
  test("a shutdown that begins while the refresh waits for the lock sends no token request", async () => {
    seedOpenAI(configDir, { expiresAt: Math.floor(Date.now() / 1000) + 60 }); const before = fs.readFileSync(tokenFile(), "utf8");
    fs.mkdirSync(`${tokenFile()}.lock`);                                       // another process holds the lock
    const p = child("--exit-on-stdin");
    await until(() => hasSaid(p, "child: lock"));                               // up, and asking for the lock it cannot have
    shutdown(p); await until(() => hasSaid(p, "child: shutdown"));
    expect(fs.existsSync(`${tokenFile()}.lock`)).toBe(true);
    fs.rmdirSync(`${tokenFile()}.lock`);                                        // the lock frees after the shutdown began
    expect(JSON.parse(await new Response(p.stdout).text())).toEqual({ token: "at-1" });   // the still-valid token, nothing sent
    expect(await p.exited).toBe(0);
    expect(fake.requests("token").length).toBe(0); expect(fs.readFileSync(tokenFile(), "utf8")).toBe(before);
    expect(fs.existsSync(`${tokenFile()}.lock`)).toBe(false);
  }, 30000);
  test("a shutdown that begins while the refresh waits for discovery sends no token request", async () => {
    seedOpenAI(configDir, { expiresAt: Math.floor(Date.now() / 1000) + 60 }); const before = fs.readFileSync(tokenFile(), "utf8");
    const release = fake.auth.gateDiscovery();
    const p = child("--exit-on-stdin");
    await until(() => fake.auth.discoveries() === 1);                           // its discovery is held at the fake
    shutdown(p); await until(() => hasSaid(p, "child: shutdown"));
    release();
    expect(JSON.parse(await new Response(p.stdout).text())).toEqual({ token: "at-1" });
    expect(fake.auth.discoveries()).toBe(1);
    expect(fake.requests("token").length).toBe(0); expect(fs.readFileSync(tokenFile(), "utf8")).toBe(before);
    expect(fs.existsSync(`${tokenFile()}.lock`)).toBe(false);
  }, 30000);
  test("a hung token request frees the lock for other processes at the scaled deadline (ruling 36)", async () => {
    seedOpenAI(configDir, { expiresAt: Math.floor(Date.now() / 1000) + 60 }); fake.auth.failNextRefresh("hang");
    const hung = childWith({ MEOWCODE_PROVIDER_TIME_SCALE: "0.005" });          // 60 s scaled to 300 ms
    expect(JSON.parse(await new Response(hung.stdout).text())).toEqual({ token: "at-1" });
    expect(fs.existsSync(`${tokenFile()}.lock`)).toBe(false); expect(readStore().accounts[CLIENT].refresh_token).toBe("rt-1");
    expect(JSON.parse(await new Response(child().stdout).text()).token).toBe(fake.auth.tokens().access);   // the next process refreshes
    expect(fake.requests("token").length).toBe(2); expect(readStore().accounts[CLIENT].refresh_token).toBe(fake.auth.tokens().refresh);
  }, 30000);
  test("a process killed while it waits for the lock changes nothing", async () => {
    seedOpenAI(configDir, { expiresAt: Math.floor(Date.now() / 1000) + 60 }); const release = fake.auth.gateRefresh();
    const a = child(); await until(() => fake.requests("token").length === 1);   // a holds the lock, its POST is at OpenAI
    const b = child(); await until(() => hasSaid(b, "child: lock"));             // b is up and asking for the lock a holds
    b.kill("SIGKILL"); await b.exited;
    expect(fake.auth.tokens().refresh).toBe("rt-1");                            // killed before a's refresh rotated
    release();
    const out = JSON.parse(await new Response(a.stdout).text());
    expect(fake.requests("token").length).toBe(1); expect(out.token).toBe(fake.auth.tokens().access);
    expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: fake.auth.tokens().access, refresh_token: fake.auth.tokens().refresh });
  }, 30000);
  test("a process killed after OpenAI rotated, before the save: the one case that loses the sign-in", async () => {
    seedOpenAI(configDir, { expiresAt: Math.floor(Date.now() / 1000) + 60 }); fake.auth.holdRefreshReplyMs(3000);
    const p = child(); await until(() => fake.auth.tokens().refresh !== "rt-1");     // OpenAI rotated; its reply is held
    p.kill("SIGKILL"); await p.exited;
    // what is left: the old pair, intact (the write never started), no temp file, and the dead holder's lock
    expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: "at-1", refresh_token: "rt-1", id_token: "idt-1" });
    expect(fs.readdirSync(providersDir()).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(fs.existsSync(`${tokenFile()}.lock`)).toBe(true);
    // the next process takes the lock over once it is stale (backdated here) and sends rt-1, which OpenAI
    // has spent: refresh_token_reused clears the tokens. The old access token still serves this one request.
    backdate(`${tokenFile()}.lock`); fake.auth.holdRefreshReplyMs(0);
    expect(JSON.parse(await new Response(child().stdout).text()).token).toBe("at-1");
    expect(fake.requests("token").length).toBe(2); expect(fake.requests("token")[1].form.refresh_token).toBe("rt-1");
    expect(readStore().accounts[CLIENT]).toMatchObject({ access_token: null, refresh_token: null, id_token: null, client_id: CLIENT });
  }, 30000);
});
