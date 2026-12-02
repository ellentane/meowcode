// A local fake of OpenAI for the sign-in, refresh and model-list tests: one node:http server at
// 127.0.0.1 with two faces, so no test ever talks to the real auth.openai.com or api.openai.com.
//   <authBase> = <url>/auth   OpenID discovery, JWKS, authorize, token and revoke (SIWC); the
//                             refresh accepts the current refresh token, rt-1 until it rotates
//   <apiBase>  = <url>/v1     GET /models (MODELS_JSON unless setModels); POST /responses answers
//                             the scripted replies in order (script()), else an "ok" cache hit
//   <url>/control             echoes the header names a POST arrived with (controlHeaderNames)
// The discovery issuer is authBase and every endpoint sits under it. ID tokens are RS256, signed
// with a key made at start and published in the JWKS.
//
// node:http rather than Bun.serve (controller ruling 7): Bun.serve holds the status line until the
// first body byte and cannot drop a socket quietly, which the refresh controls need.
import crypto from "node:crypto";
import http from "node:http";
import { MODELS_JSON, SCOPE_LIST } from "./openai-env.js";
import { oaCompleted, oaStream, oaText } from "./openai-stream.js";

const DYNAMIC_CLIENT = "dynamic_agent_client";
const RESOURCE = "https://api.openai.com/v1";
const KID = "fake-openai-key-1";

const b64url = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const random = (n = 18) => crypto.randomBytes(n).toString("base64url");

function signJwt(payload, privateKey) {
  const input = `${b64url({ alg: "RS256", kid: KID, typ: "JWT" })}.${b64url(payload)}`;
  return `${input}.${crypto.sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;
}

// Unscripted requests get a cache hit, so a cache-miss warning only ever comes from a scripted miss.
const DEFAULT_REPLY = Object.freeze({ events: oaStream(oaText("ok"), oaCompleted({ input: 1000, cached: 900, output: 5 })) });

function lastUserText(body) {
  const input = Array.isArray(body?.input) ? body.input : [];
  const last = input.findLast((item) => item?.role === "user");
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  return (Array.isArray(last.content) ? last.content : []).filter((part) => part?.type === "input_text").map((part) => part.text).join("\n");
}
const fits = (entry, body) =>
  (entry.match === undefined || lastUserText(body).includes(entry.match)) &&
  (entry.model === undefined || String(body?.model ?? "").includes(entry.model));

export async function startFakeOpenAI() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const otherKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey; // for badSignature
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" };
  const sockets = new Set();
  const FACES = ["authorize", "token", "revoke", "models", "responses"];

  let state;
  const fresh = () => ({
    user: { sub: "user-1", email: "test@example.com" },
    scopes: [...SCOPE_LIST],
    nextClientId: "oaiapp_test0001",
    failExchange: null,
    failRefresh: [],         // queued: each refresh takes the next one
    refreshDelay: 0,         // before the refresh is handled (OpenAI has not rotated yet)
    refreshHold: 0,          // after OpenAI rotated, before the reply goes out
    refreshGate: null,       // a promise the next refreshes wait on (gateRefresh), before rotating
    discoveryGate: null,     // a promise the discovery answers wait on (gateDiscovery)
    discoveries: 0,          // discovery requests received
    failRevoke: null,
    discoveryDelay: 0,       // before the OpenID discovery answers
    overrides: {},
    models: MODELS_JSON,
    replies: [],             // scripted /responses replies: { reply, match, model }
    codes: new Map(),        // code -> what the authorize request asked for
    access: "at-1",          // the pair seedOpenAI writes, so a seeded file refreshes
    refresh: "rt-1",
    serial: 0,
    logs: Object.fromEntries(FACES.map((f) => [f, []])),
  });
  state = fresh();
  const current = () => state;

  const sendJson = (res, status, json) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(json));
  };

  // A fresh pair of tokens for `client`, and the token response that carries them.
  function issue({ client, sub, email, nonce }, state = current()) {
    state.serial += 1;
    const nowS = Math.floor(Date.now() / 1000);
    state.access = `fake-at-${state.serial}-${random(6)}`;
    state.refresh = `fake-rt-${state.serial}-${random(6)}`;
    const { badSignature, ...claims } = state.overrides;
    const payload = { iss: authBase, aud: client, sub, email, iat: nowS, exp: nowS + 3600, ...(nonce === undefined ? {} : { nonce }), ...claims };
    return {
      access_token: state.access, refresh_token: state.refresh, id_token: signJwt(payload, badSignature ? otherKey : privateKey),
      token_type: "Bearer", expires_in: 3600, earliest_refresh_at: nowS + 120, scope: state.scopes.join(" "),
    };
  }

  function authorize(req, res, url) {
    const q = Object.fromEntries(url.searchParams);
    state.logs.authorize.push({ path: url.pathname, headers: { ...req.headers }, query: q });
    if (!q.redirect_uri) return sendJson(res, 400, { error: "invalid_request", error_description: "no redirect_uri" });
    const dynamic = q.client_id === DYNAMIC_CLIENT;
    const client = dynamic ? state.nextClientId : q.client_id;
    const code = `fake-code-${random()}`;
    state.codes.set(code, { client, redirect_uri: q.redirect_uri, challenge: q.code_challenge, nonce: q.nonce, ...state.user });
    const back = new URL(q.redirect_uri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", q.state ?? "");
    if (dynamic && client) back.searchParams.set("client_id", client);
    res.writeHead(302, { location: back.toString() });
    res.end();
  }

  async function token(req, res, url, form) {
    const state = current();                                               // a request finishing after reset() leaves the new state alone
    const record = { path: url.pathname, headers: { ...req.headers }, form };
    state.logs.token.push(record);
    if (form.grant_type === "authorization_code") {
      if (state.failExchange) {
        const error = state.failExchange; state.failExchange = null;
        return sendJson(res, 400, { error, error_description: "fake: failed on request" });
      }
      const grant = state.codes.get(form.code);
      state.codes.delete(form.code);                                       // single use
      const verifierOk = grant && crypto.createHash("sha256").update(String(form.code_verifier ?? "")).digest("base64url") === grant.challenge;
      if (!grant || !verifierOk || form.redirect_uri !== grant.redirect_uri || form.resource !== RESOURCE) return sendJson(res, 400, { error: "invalid_grant" });
      if (form.client_id !== grant.client) return sendJson(res, 401, { error: "invalid_client" });
      return sendJson(res, 200, issue({ client: grant.client, sub: grant.sub, email: grant.email, nonce: grant.nonce }, state));
    }
    if (form.grant_type === "refresh_token") {
      if (state.refreshDelay) await new Promise((r) => setTimeout(r, state.refreshDelay));
      if (state.refreshGate) await state.refreshGate;
      if (state.failRefresh.length) {
        const how = state.failRefresh.shift();
        if (how === "network") { req.socket.destroy(); return; }
        if (how === "hang") { record.dropped = false; req.socket.once("close", () => { record.dropped = true; }); return; }   // never answers, never rotates
        if (how === "not-json") { res.writeHead(200, { "content-type": "text/html" }); res.end("<html><body>fake: not json</body></html>"); return; }
        if (typeof how === "number") return sendJson(res, how, { error: { message: `fake: HTTP ${how}`, code: null } });
        if (typeof how === "object") return sendJson(res, how.status, how.json);
        return sendJson(res, 400, { error: how, error_description: "fake: failed on request" });
      }
      if (!state.refresh || form.refresh_token !== state.refresh) return sendJson(res, 400, { error: "refresh_token_reused" });
      const reply = issue({ client: form.client_id, ...state.user }, state);   // rotated: the old refresh token is spent from here
      if (state.refreshHold) await new Promise((r) => setTimeout(r, state.refreshHold));
      return sendJson(res, 200, reply);
    }
    return sendJson(res, 400, { error: "unsupported_grant_type" });
  }

  // A /responses reply: { events } (SSE text, no Content-Type, as SIWC sends it), { raw: steps }
  // (a string verbatim, { sleep: ms }, { drop: true } destroys the socket), or { status, json, headers? }.
  function respond(req, res, record, reply) {
    if (reply.events !== undefined) return stream(req, res, record, [reply.events], reply.headers ?? {});
    if (reply.raw !== undefined) return stream(req, res, record, reply.raw, reply.headers ?? {});
    res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(reply.headers ?? {}) });
    res.end(JSON.stringify(reply.json ?? {}));
  }

  async function stream(req, res, record, steps, headers) {
    res.writeHead(200, headers);
    res.flushHeaders();
    let timer = null, wake = null, gone = false, dropped = false, flushed = Promise.resolve();
    res.on("close", () => {
      if (res.writableEnded || dropped) return;
      gone = true;
      record.closed = true;
      clearTimeout(timer);
      wake?.();
    });
    for (const step of steps) {
      if (gone) return;
      if (step && typeof step === "object" && step.sleep !== undefined) {
        await new Promise((resolve) => { wake = resolve; timer = setTimeout(resolve, step.sleep); });
      } else if (step && typeof step === "object" && step.drop) {
        // Let what was written reach the client first; a destroy discards unflushed writes.
        dropped = true;
        await flushed;
        await new Promise((resolve) => setTimeout(resolve, 20));
        req.socket.destroy();
        return;
      } else {
        flushed = new Promise((resolve) => res.write(String(step), () => resolve()));
      }
    }
    if (!gone) res.end();
  }

  function handle(req, res, buffer) {
    const url = new URL(req.url, "http://fake.invalid");
    const p = url.pathname;
    const raw = buffer.toString("utf8");
    if (p === "/auth/.well-known/openid-configuration") {
      const answer = () => sendJson(res, 200, {
        issuer: authBase, authorization_endpoint: `${authBase}/api/accounts/authorize`, token_endpoint: `${authBase}/api/accounts/oauth/token`,
        revocation_endpoint: `${authBase}/api/accounts/oauth/revoke`, jwks_uri: `${authBase}/.well-known/jwks.json`,
      });
      state.discoveries += 1;
      const gate = state.discoveryGate;
      if (gate) return gate.then(answer);
      return state.discoveryDelay ? new Promise((r) => setTimeout(r, state.discoveryDelay)).then(answer) : answer();
    }
    if (p === "/auth/.well-known/jwks.json") return sendJson(res, 200, { keys: [jwk] });
    if (p === "/auth/api/accounts/authorize" && req.method === "GET") return authorize(req, res, url);
    if (p === "/auth/api/accounts/oauth/token" && req.method === "POST") return token(req, res, url, Object.fromEntries(new URLSearchParams(raw)));
    if (p === "/auth/api/accounts/oauth/revoke" && req.method === "POST") {
      const form = Object.fromEntries(new URLSearchParams(raw));
      state.logs.revoke.push({ path: p, headers: { ...req.headers }, form });
      if (state.failRevoke !== null) {
        const status = state.failRevoke; state.failRevoke = null;
        return sendJson(res, status, { error: { message: `fake: HTTP ${status}`, code: null } });
      }
      if (form.token && form.token === state.refresh) state.refresh = null;   // a revoked refresh token refreshes no more
      return sendJson(res, 200, {});
    }
    if (p === "/v1/models" && req.method === "GET") {
      state.logs.models.push({ path: p, headers: { ...req.headers } });
      if (!state.access || req.headers.authorization !== `Bearer ${state.access}`) return sendJson(res, 401, { error: { message: "fake: bad token", code: "invalid_api_key" } });
      return sendJson(res, 200, state.models);
    }
    if (p === "/control" && req.method === "POST") return sendJson(res, 200, { headers: Object.keys(req.headers).map((h) => h.toLowerCase()).sort() });
    if (p === "/v1/responses" && req.method === "POST") {
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      const record = { path: p, headers: { ...req.headers }, body, closed: false };
      state.logs.responses.push(record);
      const at = state.replies.findIndex((entry) => fits(entry, body));
      let reply = at < 0 ? DEFAULT_REPLY : state.replies.splice(at, 1)[0].reply;
      if (typeof reply === "function") reply = reply(record);
      reply.before?.();
      return respond(req, res, record, reply);
    }
    return sendJson(res, 404, { error: `fake openai: no ${req.method} ${p}` });
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      Promise.resolve().then(() => handle(req, res, Buffer.concat(chunks))).catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { error: `fake openai: ${err.message}` });
        else req.socket.destroy();
      });
    });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const authBase = `${url}/auth`;
  const apiBase = `${url}/v1`;

  return {
    url, authBase, apiBase,
    auth: {
      setUser({ sub, email }) { state.user = { sub, email }; },
      grantScopes(list) { state.scopes = [...list]; },
      issueClientId(id) { state.nextClientId = id; },          // null: the callback carries no client_id
      failNextExchange(code) { state.failExchange = code; },
      // one refresh, queued (each call adds one; the refreshes take them in order): "network" (the
      // socket dropped), "hang" (no answer ever; its log entry's `dropped` turns true when the client
      // gives up), "not-json" (a 200 HTML page), an HTTP status, { status, json } (sent as given,
      // nothing rotated), or an error code (a 400 with it)
      failNextRefresh(how) { state.failRefresh.push(how); },
      refreshDelayMs(ms) { state.refreshDelay = ms; },
      holdRefreshReplyMs(ms) { state.refreshHold = ms; },
      failNextRevoke(status) { state.failRevoke = status; },          // the next revocation answers this status
      discoveryDelayMs(ms) { state.discoveryDelay = ms; },
      // Holds every refresh that arrives (logged, not yet rotated) or every discovery answer until
      // the function returned is called: a test then knows the request is at the fake while it waits.
      gateRefresh() { let open; state.refreshGate = new Promise((r) => { open = r; }); return () => { state.refreshGate = null; open(); }; },
      gateDiscovery() { let open; state.discoveryGate = new Promise((r) => { open = r; }); return () => { state.discoveryGate = null; open(); }; },
      discoveries: () => state.discoveries,
      tokens: () => ({ access: state.access, refresh: state.refresh }),
      idTokenOverrides(claims) { state.overrides = { ...claims }; },        // { badSignature: true } signs with another key
    },
    setModels(json) { state.models = json; },
    // A /responses reply for the next request that fits: `match` is a substring of the text of the
    // last input item with role "user" (its input_text parts joined), `model` one of body.model. A
    // reply may be a function (request) => reply, called when its request arrives; `before`, when
    // given, is called then too (tests move their clock there).
    script(reply, { match, model } = {}) { state.replies.push({ reply, match, model }); },
    // The lower-cased names of the headers a POST of `headers` with a body arrives with: the list
    // plus what the transport adds. Not recorded as a request.
    async controlHeaderNames(headers) {
      const res = await fetch(`${url}/control`, { method: "POST", headers, body: "{}" });
      return (await res.json()).headers;
    },
    // What a browser does with the authorize URL: follow the redirects to the loopback callback.
    async browse(start) {
      let at = start;
      for (let hop = 0; hop < 5; hop++) {
        const res = await fetch(at, { redirect: "manual" });
        const next = res.headers.get("location");
        if (res.status < 300 || res.status >= 400 || !next) return res;
        await res.arrayBuffer();
        at = new URL(next, at).toString();
      }
      throw new Error("fake openai: too many redirects");
    },
    requests: (face) => state.logs[face],
    reset() { state = fresh(); },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
