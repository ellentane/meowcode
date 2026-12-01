import "./support/openai-env.js";
// Sign in with ChatGPT against the local fake (test/support/fake-openai.js): registration, PKCE,
// the loopback callback, the code exchange, every ID-token check and the plan scope, and the store
// writes. Nothing here reaches the real OpenAI or the real config directory.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import crypto, { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { cleanProviders, dirLock } from "./support/openai-env.js";
import { startFakeOpenAI } from "./support/fake-openai.js";
import {
  AUTH_BASE, PLAN_SCOPE, authBase, beginLogin, buildAuthorizeUrl, discover, providersDir, readStore, tokenFile, verifyIdToken,
} from "../customize/added/src/meow-openai-auth.js";
import { readModelCache } from "../customize/added/src/meow-openai-models.js";

let fake;
const saved = {};
const DEPS = { fetchImpl: fetch, lock: dirLock, now: Date.now };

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
beforeEach(() => { cleanProviders(); fake.reset(); });
afterEach(() => { cleanProviders(); });

const login = async (opts = {}) => { const a = await beginLogin(DEPS, opts); const r = fake.browse(a.url); return { a, r: await a.done, page: await r }; };
test("first sign-in: host id first, a new registration, a v2 record, the model list", async () => {
  const a = await beginLogin(DEPS);
  const hostId = readStore().ext_agent_host_id;                         // persisted before the browser opens
  expect(hostId).toMatch(/^urn:uuid:[0-9a-f-]{36}$/); expect(a.firstSignIn).toBe(true);
  const q = Object.fromEntries(new URL(a.url).searchParams);
  expect(q).toMatchObject({ response_type: "code", client_id: "dynamic_agent_client", agent_name_hint: "Meowcode", ext_agent_host_id: hostId,
    scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct", resource: "https://api.openai.com/v1", code_challenge_method: "S256" });
  expect(q.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/); expect(a.redirectUri).toBe(q.redirect_uri);
  await fake.browse(a.url);
  expect(await a.done).toEqual({ ok: true, email: "test@example.com", clientId: "oaiapp_test0001", models: 2 });
  const s = readStore();
  expect(s).toMatchObject({ version: 2, active_client_id: "oaiapp_test0001", pending: null, ext_agent_host_id: hostId });
  const rec = s.accounts.oaiapp_test0001;
  expect(rec).toMatchObject({ issuer: fake.authBase, subject: "user-1", email: "test@example.com", client_id: "oaiapp_test0001", plan_usage_enabled: true, token_type: "Bearer", previous_client_ids: [] });
  expect(rec.login_checks).toMatchObject({ signature: true, issuer: true, audience: true, expiry: true, nonce: true, scope_plan: true, mode: "new-registration" });
  expect(rec.expires_at).toBeLessThan(1e11); expect(rec.earliest_refresh_at).toBeLessThan(1e11);
  expect(fake.requests("token")[0].form).toMatchObject({ grant_type: "authorization_code", client_id: "oaiapp_test0001", resource: "https://api.openai.com/v1", redirect_uri: q.redirect_uri });
  expect(createHash("sha256").update(fake.requests("token")[0].form.code_verifier).digest("base64url")).toBe(q.code_challenge);
  expect(readModelCache("oaiapp_test0001").rows.length).toBe(2);
});
test("a second sign-in reuses the registration", async () => {
  await login(); const { a, r } = await login();
  const q = new URL(a.url).searchParams;
  expect(q.get("client_id")).toBe("oaiapp_test0001"); expect(q.has("agent_name_hint")).toBe(false); expect(q.get("id_token_hint")).toBeTruthy();
  expect(a.firstSignIn).toBe(false); expect(r.ok).toBe(true); expect(readStore().accounts.oaiapp_test0001.login_checks.mode).toBe("reauth");
});
test("--new registers again for another account and switches the active record", async () => {
  await login(); fake.auth.setUser({ sub: "user-2", email: "two@example.com" }); fake.auth.issueClientId("oaiapp_test0002");
  const { r } = await login({ fresh: true });
  expect(r).toMatchObject({ ok: true, clientId: "oaiapp_test0002" });
  expect(Object.keys(readStore().accounts).sort()).toEqual(["oaiapp_test0001", "oaiapp_test0002"]); expect(readStore().active_client_id).toBe("oaiapp_test0002");
});
test("each ID token check, and the plan scope, refuse the sign-in and store no tokens", async () => {
  for (const claims of [{ iss: "https://evil.example" }, { aud: "oaiapp_other" }, { exp: 1 }, { nonce: "other" }, { badSignature: true }]) {
    fake.reset(); cleanProviders(); fake.auth.idTokenOverrides(claims);
    const { r } = await login();
    expect(r.ok).toBe(false); expect(r.reason).toMatch(/^The ID token failed its \w+ check/); expect(readStore()?.accounts ?? {}).toEqual({});
  }
  fake.reset(); fake.auth.grantScopes(["openid", "profile", "email", "offline_access", "resource.invoke"]);
  expect((await login()).r.reason).toBe("ChatGPT plan usage isn't enabled for this sign-in (the chatgpt.tokens.use.direct scope was not granted).");
});
test("a reauth that comes back as another account is refused; the old record stays", async () => {
  await login(); const before = readStore().accounts.oaiapp_test0001;
  fake.auth.setUser({ sub: "user-9", email: "nine@example.com" });
  expect((await login()).r.reason).toBe("This is a different ChatGPT account from the one this registration belongs to; run /openai login --new to add it.");
  expect(readStore().accounts.oaiapp_test0001).toEqual(before);
});
test("state mismatch and a callback error fail", async () => {
  const a = await beginLogin(DEPS); const u = new URL(a.redirectUri);
  await fetch(`${u}?code=c&state=wrong`); expect((await a.done).reason).toBe("The browser returned a different sign-in attempt.");
  const b = await beginLogin(DEPS); const s = new URL(b.url).searchParams.get("state");
  await fetch(`${b.redirectUri}?error=access_denied&error_description=no&state=${s}`); expect((await b.done).reason).toBe("OpenAI returned access_denied: no.");
});
test("a failed exchange keeps the issued client id; the next sign-in uses it", async () => {
  fake.auth.failNextExchange("invalid_grant");
  expect((await login()).r.reason).toBe("The code exchange failed: invalid_grant.");
  expect(readStore().pending.client_id).toBe("oaiapp_test0001");
  const { a, r } = await login();
  expect(new URL(a.url).searchParams.get("client_id")).toBe("oaiapp_test0001"); expect(r.ok).toBe(true); expect(readStore().pending).toBeNull();
});
test("cancel frees the port and keeps the pending client", async () => {     // Review Focus 2
  fake.auth.failNextExchange("invalid_grant"); await login();                  // leaves pending.client_id = oaiapp_test0001
  const pending = readStore().pending; expect(pending.client_id).toBe("oaiapp_test0001");
  const a = await beginLogin(DEPS, { port: 0 }); const port = Number(new URL(a.redirectUri).port);
  a.cancel(); expect(await a.done).toEqual({ ok: false, reason: "The sign-in was cancelled." });
  expect(readStore().pending).toEqual(pending);
  const again = http.createServer(); await new Promise((ok, no) => again.once("error", no).listen(port, "127.0.0.1", ok)); again.close();
});
test("an unreadable token file is moved aside, not overwritten", async () => {   // Review Focus 3
  fs.mkdirSync(providersDir(), { recursive: true }); fs.writeFileSync(tokenFile(), '{"version":3,"accounts":{"x":{}}}');
  const { r } = await login(); expect(r.ok).toBe(true);
  const aside = fs.readdirSync(providersDir()).filter((f) => f.startsWith("openai.json.unreadable-"));
  expect(aside.length).toBe(1); expect(fs.readFileSync(path.join(providersDir(), aside[0]), "utf8")).toBe('{"version":3,"accounts":{"x":{}}}');
});
test("the first sign-in on a fresh install locks without a providers directory", async () => {
  cleanProviders(); expect((await login()).r.ok).toBe(true);   // dirLock makes no directory
});
test("timeout", async () => { const a = await beginLogin(DEPS, { timeoutMs: 50 }); expect((await a.done).reason).toBe("No sign-in arrived within 10 minutes."); });
test("the listener binds 127.0.0.1 only", async () => {
  const a = await beginLogin(DEPS, { port: 0 });
  await expect(fetch(a.redirectUri.replace("127.0.0.1", "[::1]"))).rejects.toThrow(); a.cancel(); await a.done;
});

// ---- beyond the brief: more of the security checks, each refusing on its own ----------------------

const stateOf = (a) => new URL(a.url).searchParams.get("state");

test("the callback page, and nothing but /auth/callback answers", async () => {
  const a = await beginLogin(DEPS, { port: 0 });
  expect((await fetch(new URL("/favicon.ico", a.redirectUri))).status).toBe(404);
  const page = await fake.browse(a.url);
  expect(await page.text()).toBe("<!doctype html><title>Meowcode</title><p>Sign-in received. You can close this tab and return to Meowcode.</p>");
  expect((await a.done).ok).toBe(true);
});
test("a new registration whose callback names no issued client, or the dynamic client, is refused", async () => {
  for (const extra of ["", "&client_id=dynamic_agent_client"]) {
    cleanProviders();
    const a = await beginLogin(DEPS, { port: 0 });
    await fetch(`${a.redirectUri}?code=c&state=${stateOf(a)}${extra}`);
    expect((await a.done).reason).toBe("OpenAI didn't issue a client id for this install.");
    expect(readStore().pending).toBeNull(); expect(fake.requests("token")).toEqual([]);
  }
});
test("a reauthorization whose callback names another client id is refused before any exchange", async () => {
  await login(); const before = readStore(); fake.reset();
  const a = await beginLogin(DEPS, { port: 0 });
  await fetch(`${a.redirectUri}?code=c&state=${stateOf(a)}&client_id=oaiapp_other`);
  expect((await a.done).reason).toBe("OpenAI returned a different client id for this sign-in.");
  expect(fake.requests("token")).toEqual([]); expect(readStore()).toEqual(before);
});
test("an error from OpenAI with the wrong state counts as a different attempt; control characters never reach the reason", async () => {
  const a = await beginLogin(DEPS, { port: 0 });
  await fetch(`${a.redirectUri}?error=access_denied&state=nope`);
  expect((await a.done).reason).toBe("The browser returned a different sign-in attempt.");
  const b = await beginLogin(DEPS, { port: 0 });
  await fetch(`${b.redirectUri}?error=bad%1b%5B2J&error_description=x%0Ay&state=${stateOf(b)}`);
  expect((await b.done).reason).toBe("OpenAI returned bad[2J: xy.");
});
test("a code exchange that gives no refresh token stores nothing", async () => {
  const noRefresh = async (url, init) => {
    const res = await fetch(url, init);
    if (!String(url).endsWith("/oauth/token")) return res;
    const { refresh_token, ...json } = await res.json();
    return new Response(JSON.stringify(json), { status: res.status, headers: { "content-type": "application/json" } });
  };
  const a = await beginLogin({ ...DEPS, fetchImpl: noRefresh });
  await fake.browse(a.url);
  expect((await a.done).reason).toBe("The code exchange failed: no_refresh_token.");
  expect(readStore().accounts).toEqual({});
});
test("a failed or empty model list still signs in, with no models", async () => {
  const down = async (url, init) => { if (String(url).endsWith("/models")) throw new Error("connection refused"); return fetch(url, init); };
  const a = await beginLogin({ ...DEPS, fetchImpl: down }); await fake.browse(a.url);
  expect(await a.done).toEqual({ ok: true, email: "test@example.com", clientId: "oaiapp_test0001", models: 0 });
  expect(readStore().active_client_id).toBe("oaiapp_test0001"); expect(readModelCache("oaiapp_test0001")).toBeNull();
  fake.setModels({ nope: true });
  expect((await login()).r).toEqual({ ok: true, email: "test@example.com", clientId: "oaiapp_test0001", models: 0 });
});
test("the same subject on a new registration keeps the old client id in previous_client_ids", async () => {
  await login(); fake.auth.issueClientId("oaiapp_test0003");
  expect((await login({ fresh: true })).r.ok).toBe(true);
  const s = readStore();
  expect(s.accounts.oaiapp_test0003.previous_client_ids).toEqual(["oaiapp_test0001"]);
  expect(s.accounts.oaiapp_test0001.subject).toBe("user-1"); expect(s.active_client_id).toBe("oaiapp_test0003");
});
test("nothing secret is logged", async () => {
  const lines = [];
  const a = await beginLogin({ ...DEPS, log: (m) => lines.push(String(m)) });
  fake.setModels({ nope: true });                                            // a logged model-list failure
  await fake.browse(a.url); expect((await a.done).ok).toBe(true);
  const rec = readStore().accounts.oaiapp_test0001, q = new URL(a.url).searchParams, form = fake.requests("token")[0].form;
  const secrets = [rec.access_token, rec.refresh_token, rec.id_token, form.code, form.code_verifier, q.get("nonce"), q.get("state"), q.get("code_challenge")];
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) for (const s of secrets) expect(line.includes(s)).toBe(false);
});

test("an ID token signed with a key the kept JWKS lacks fetches the JWKS again, once", async () => {
  const stale = async (url, init) => String(url).endsWith("/jwks.json") ? Response.json({ keys: [] }) : fetch(url, init);
  expect((await discover({ fetchImpl: stale, fresh: true })).jwks.keys).toEqual([]);   // as if OpenAI rotated keys since
  expect((await login()).r.ok).toBe(true);
  expect((await discover({ fetchImpl: fetch })).jwks.keys.length).toBe(1);
});

// Review I-1: any local process can reach the listener. Raw bytes over a socket, answer and all.
const rawRequest = (port, bytes) => new Promise((resolve) => {
  let out = "";
  const s = net.connect(port, "127.0.0.1", () => s.write(bytes));
  s.on("data", (d) => { out += d; });
  s.on("close", () => resolve(out));
  s.on("error", () => resolve(out));
  setTimeout(() => s.destroy(), 1000);
});
test("malformed requests get a 400, never throw, and leave the sign-in waiting for the real callback", async () => {
  const thrown = [];
  const onThrow = (e) => thrown.push(String(e?.message ?? e));
  process.on("uncaughtException", onThrow); process.on("unhandledRejection", onThrow);
  try {
    const a = await beginLogin(DEPS, { port: 0 }); const port = Number(new URL(a.redirectUri).port);
    const bad = ["GET http://x:abc/ HTTP/1.1\r\nhost: x\r\n\r\n", "GET //x:abc/auth/callback?state=s HTTP/1.1\r\nhost: x\r\n\r\n",
      "GET http://[::1/auth/callback HTTP/1.1\r\nhost: x\r\n\r\n", "\x00\x01\x02 junk\r\n\r\n", "GET /auth/callback HTTP/9.9.9\r\n\r\n"];
    for (const b of bad) {
      const answer = await rawRequest(port, b);
      expect(answer).toMatch(/^HTTP\/1\.[01] 400/); expect(answer).not.toContain("x:abc"); expect(answer).not.toContain("junk");
    }
    await Promise.all(Array.from({ length: 30 }, () => rawRequest(port, bad[0])));             // a burst
    await new Promise((r) => setTimeout(r, 50));
    expect(thrown).toEqual([]);
    await fake.browse(a.url);
    expect(await a.done).toMatchObject({ ok: true, clientId: "oaiapp_test0001" });
    expect(thrown).toEqual([]);
  } finally { process.off("uncaughtException", onThrow); process.off("unhandledRejection", onThrow); }
});

// ---- the pieces on their own -------------------------------------------------------------------

test("authBase honours only a loopback override", () => {
  const was = process.env.MEOWCODE_OPENAI_AUTH_BASE;
  try {
    process.env.MEOWCODE_OPENAI_AUTH_BASE = "https://auth.evil.example";
    expect(authBase()).toBe(AUTH_BASE);
    delete process.env.MEOWCODE_OPENAI_AUTH_BASE;
    expect(authBase()).toBe("https://auth.openai.com");
  } finally { process.env.MEOWCODE_OPENAI_AUTH_BASE = was; }
  expect(authBase()).toBe(fake.authBase);
});
test("discovery: the issuer must be the auth base; a failure is not remembered, a success is", async () => {
  const was = process.env.MEOWCODE_OPENAI_AUTH_BASE;
  process.env.MEOWCODE_OPENAI_AUTH_BASE = "http://127.0.0.1:9/discovery-test";
  const base = authBase();
  let issuer = "https://evil.example", calls = 0;
  const stub = async (url) => {
    calls += 1;
    if (String(url).endsWith("/jwks.json")) return Response.json({ keys: [] });
    return Response.json({ issuer, authorization_endpoint: `${base}/a`, token_endpoint: `${base}/t`, revocation_endpoint: `${base}/r`, jwks_uri: `${base}/jwks.json` });
  };
  try {
    await expect(discover({ fetchImpl: stub })).rejects.toThrow(/issuer/);
    issuer = base;
    const d = await discover({ fetchImpl: stub });
    expect(d).toMatchObject({ issuer: base, token_endpoint: `${base}/t`, revocation_endpoint: `${base}/r`, jwks: { keys: [] } });
    const before = calls; await discover({ fetchImpl: stub }); expect(calls).toBe(before);
  } finally { process.env.MEOWCODE_OPENAI_AUTH_BASE = was; }
});
test("buildAuthorizeUrl: agent_name_hint for a new registration only, hints for a reauth", () => {
  const p = { clientId: "dynamic_agent_client", redirectUri: "http://127.0.0.1:1455/auth/callback", state: "s", nonce: "n", challenge: "c", hostId: "urn:uuid:x" };
  const first = new URL(buildAuthorizeUrl("https://auth.example/authorize", p)).searchParams;
  expect(first.get("agent_name_hint")).toBe("Meowcode"); expect(first.has("id_token_hint")).toBe(false);
  const again = new URL(buildAuthorizeUrl("https://auth.example/authorize", { ...p, clientId: "oaiapp_x", idTokenHint: "h", loginHint: "e@x" })).searchParams;
  expect(again.has("agent_name_hint")).toBe(false); expect(again.get("id_token_hint")).toBe("h"); expect(again.get("login_hint")).toBe("e@x");
  expect(first.get("scope").split(" ")).toContain(PLAN_SCOPE);
});

// verifyIdToken against a key made here.
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWKS = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] };
const jwt = (payload, header = { alg: "RS256", kid: "k1" }, key = privateKey) => {
  const input = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  return `${input}.${header.alg === "none" ? "" : crypto.sign("sha256", Buffer.from(input), key).toString("base64url")}`;
};
const NOW = 1_800_000_000_000;
const GOOD = { iss: "https://auth.example", aud: "oaiapp_x", sub: "u", nonce: "n1", exp: NOW / 1000 + 600 };
const OPTS = { jwks: JWKS, issuer: "https://auth.example", clientId: "oaiapp_x", nonce: "n1", now: NOW };
const failed = (v) => Object.entries(v.checks).filter(([, ok]) => !ok).map(([k]) => k);

test("verifyIdToken: a good token passes every check", async () => {
  const v = await verifyIdToken(jwt(GOOD), OPTS);
  expect(v).toMatchObject({ ok: true, checks: { signature: true, issuer: true, audience: true, expiry: true, nonce: true }, payload: { sub: "u" } });
});
test("verifyIdToken: each check fails on its own", async () => {
  expect(failed(await verifyIdToken(jwt({ ...GOOD, iss: "https://auth.example/" }), OPTS))).toEqual(["issuer"]);
  expect(failed(await verifyIdToken(jwt({ ...GOOD, aud: ["oaiapp_y"] }), OPTS))).toEqual(["audience"]);
  expect(failed(await verifyIdToken(jwt({ ...GOOD, aud: ["oaiapp_x", "oaiapp_y"], azp: "oaiapp_y" }), OPTS))).toEqual(["audience"]);
  expect(failed(await verifyIdToken(jwt({ ...GOOD, nonce: undefined }), OPTS))).toEqual(["nonce"]);
  expect(failed(await verifyIdToken(jwt(GOOD), { ...OPTS, nonce: undefined }))).toEqual(["nonce"]);
  expect(failed(await verifyIdToken(jwt({ ...GOOD, exp: "9999999999" }), OPTS))).toEqual(["expiry"]);
});
test("verifyIdToken: expiry allows 120 s of clock skew and no more", async () => {
  expect((await verifyIdToken(jwt({ ...GOOD, exp: NOW / 1000 - 119 }), OPTS)).checks.expiry).toBe(true);
  expect((await verifyIdToken(jwt({ ...GOOD, exp: NOW / 1000 - 121 }), OPTS)).checks.expiry).toBe(false);
});
test("verifyIdToken: the signature check refuses another key, alg none, an unknown kid, a changed payload and junk", async () => {
  const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  expect(failed(await verifyIdToken(jwt(GOOD, undefined, other), OPTS))).toEqual(["signature"]);
  expect(failed(await verifyIdToken(jwt(GOOD, { alg: "none", kid: "k1" }), OPTS))).toEqual(["signature"]);
  expect(failed(await verifyIdToken(jwt(GOOD, { alg: "HS256", kid: "k1" }), OPTS))).toEqual(["signature"]);
  expect(failed(await verifyIdToken(jwt(GOOD, { alg: "RS256", kid: "k2" }), OPTS))).toEqual(["signature"]);
  const [h, , s] = jwt(GOOD).split(".");
  expect(failed(await verifyIdToken(`${h}.${Buffer.from(JSON.stringify({ ...GOOD, sub: "v" })).toString("base64url")}.${s}`, OPTS))).toEqual(["signature"]);
  for (const junk of [undefined, "", "a.b", "not.a.jwt", 42]) {
    const v = await verifyIdToken(junk, OPTS);
    expect(v.ok).toBe(false); expect(v.checks.signature).toBe(false);
  }
});
