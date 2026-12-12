import "./support/gemini-env.js";
// Google in the composition root (meow-provider-client.js, Plan 2 Task 8): registerGoogle's
// registration (the Gemini translator, a delegating auth and Google's cache monitor), the list
// refresh it starts once after the process's first token, the registry reload after a list write,
// the signed-out answers that never send a request, and the transport the Code Assist calls use.
// Run against a built tree (MEOWCODE_SRC=<tree>): the client and every module it shares state with
// are the tree's. The fake's google face stands in for Code Assist; its scripts are FIFO only (a
// Code Assist body has no messages for `match` to read). Nothing here runs secret-tool or agy, reads
// the owner's keyring or config, or reaches Google.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { MSG_URL, geminiReply, post, sseEvents, startFakeProvider, user } from "./support/fake-provider.js";
import { GOOGLE_ROWS, configDir, seedGoogle } from "./support/gemini-env.js";
import { cleanProviders } from "./support/openai-env.js";
import { linked } from "./support/upstream.js";

const SRC = process.env.MEOWCODE_SRC ? path.resolve(process.env.MEOWCODE_SRC) : null;
const tree = async (mod) => import(path.join(SRC, mod));

const SIGNED_OUT = "Gemini models need `/gemini login`";
const COUNT_URL = MSG_URL.replace("/messages", "/messages/count_tokens");

// Polls `check` every 10 ms for up to `ms`.
async function until(check, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (check()) return true;
  return check();
}

describe.skipIf(!SRC)("google in the composition root", () => {
  let fake, client, fetchMod, models, monitor, auth, api;
  const savedBase = process.env.MEOWCODE_GEMINI_BASE_URL;
  beforeAll(async () => {
    fake = await startFakeProvider();
    process.env.MEOWCODE_GEMINI_BASE_URL = fake.googleUrl;
    client = await tree("meow-provider-client.js");
    fetchMod = await tree("meow-provider-fetch.js");
    models = await tree("meow-models.js");
    monitor = await tree("meow-cache-monitor.js");
    auth = await tree("meow-gemini-auth.js");
    api = await tree("meow-gemini-api.js");
  });
  beforeEach(() => {
    cleanProviders(); fake.reset(); models._resetRegistry(); fetchMod._resetProviderState(); auth._resetGeminiAuth();
    monitor.geminiCacheMonitor.reset(); monitor.cacheMonitor.reset();
  });
  afterEach(() => { client.registerGoogle(); cleanProviders(); models._resetRegistry(); });
  afterAll(async () => {
    await fake?.close();
    if (savedBase === undefined) delete process.env.MEOWCODE_GEMINI_BASE_URL; else process.env.MEOWCODE_GEMINI_BASE_URL = savedBase;
  });

  const googleFetch = (model = "gemini-4-neon") => fetchMod.createProviderFetch({ provider: "google", model, cacheKey: "k-1", streamKey: "s-1" }, { timeScale: 0.001 });
  const send = (f, body = {}) => f(MSG_URL, post({ model: "gemini-4-neon", stream: true, messages: [user("hi")], ...body }));

  test("google is registered on import, with the Gemini translator and Google's monitor", async () => {
    const reg = fetchMod.providerFor("google");
    expect(reg.translator.base).toBe((await tree("meow-gemini-wire.js")).geminiTranslator); // wrapped for native search
    expect(reg.monitor).toBe(monitor.geminiCacheMonitor);
    expect(Object.keys(reg.auth).sort()).toEqual(["refresh", "signedIn", "token", "wire"]);
  });

  test("the Code Assist calls go through the proxy-aware transport the root installs", () => {
    expect(api.geminiTransport()).toBe(client.tokenTransport);
  });

  test("registerGoogle registers the monitor and refreshes the list once, after the first successful token", async () => {
    const calls = [], standIn = { token: async () => "t", refresh: async () => true, wire: () => ({ project: "p" }) };
    client.registerGoogle({ auth: standIn, refreshList: async (a) => calls.push(a) });
    const reg = fetchMod.providerFor("google");
    expect(reg.monitor).toBe(monitor.geminiCacheMonitor);
    expect(calls).toEqual([]);                                                      // registering asks for nothing
    await reg.auth.token(); await reg.auth.token(); await Bun.sleep(0);
    expect(calls).toEqual([{ token: "t", project: "p" }]); expect(reg.auth.wire()).toEqual({ project: "p" });
    expect(await reg.auth.refresh("t")).toBe(true);
  });

  test("no token, no list refresh", async () => {
    const calls = [];
    for (const token of [async () => null, async () => { throw new auth.GeminiAuthProblem("keyring_locked"); }]) {
      client.registerGoogle({ auth: { token, refresh: async () => false, wire: () => ({ project: "p" }) }, refreshList: async (a) => calls.push(a) });
      const reg = fetchMod.providerFor("google");
      await reg.auth.token().catch(() => {}); await reg.auth.token().catch(() => {}); await Bun.sleep(20);
    }
    expect(calls).toEqual([]);
  });

  test("a list refresh that fails is swallowed, and is not tried again in the process", async () => {
    let tries = 0;
    client.registerGoogle({ auth: { token: async () => "t", refresh: async () => true, wire: () => ({ project: "p" }) }, refreshList: async () => { tries += 1; throw new Error("boom"); } });
    const reg = fetchMod.providerFor("google");
    expect(await reg.auth.token()).toBe("t"); await Bun.sleep(20);
    expect(await reg.auth.token()).toBe("t"); await Bun.sleep(20);
    expect(tries).toBe(1);
  });

  test("the background refresh writes a stale list and reloads the registry", async () => {   // controller addition B2
    seedGoogle(configDir, { rows: [GOOGLE_ROWS[0]], fetchedAt: Date.now() - 2 * 3600e3 });
    models._resetRegistry();
    expect(models.registryEntry("gemini-4-carbon")).toMatchObject({ provider: "google", listed: false });
    client.registerGoogle({ auth: { token: async () => "gg-1", refresh: async () => true, wire: () => ({ project: "proj-test" }) } });
    await fetchMod.providerFor("google").auth.token();
    expect(await until(() => models.registryEntry("gemini-4-carbon")?.listed === true)).toBe(true);
    const [q] = fake.requests("google");
    expect([fake.requests("google").length, q.path, q.body, q.headers.authorization, q.headers["user-agent"]])
      .toEqual([1, "/google/v1internal:fetchAvailableModels", { project: "proj-test" }, "Bearer gg-1", api.GEMINI_USER_AGENT]);
    expect(models.listedEntries("google").map((e) => e.id)).toEqual(GOOGLE_ROWS.map((r) => r.id));
  });

  test("a fresh list is not fetched again", async () => {
    seedGoogle(configDir);
    client.registerGoogle({ auth: { token: async () => "gg-1", refresh: async () => true, wire: () => ({ project: "proj-test" }) } });
    await fetchMod.providerFor("google").auth.token(); await Bun.sleep(50);
    expect(fake.requests("google")).toEqual([]);
  });

  test("one Google request through the fetch is recorded by Google's monitor", async () => {
    seedGoogle(configDir); models._resetRegistry();
    client.registerGoogle({ auth: { token: async () => "gg-1", refresh: async () => true, wire: () => ({ project: "proj-test" }), signedIn: () => true }, refreshList: async () => false });
    const events = await sseEvents(await send(googleFetch()));
    expect(events.filter((e) => e.delta?.type === "text_delta").map((e) => e.delta.text)).toEqual(["ok"]);
    const [q] = fake.requests("google");
    expect(Object.keys(q.body)).toEqual(["project", "model", "request"]);            // envelope key order, project from the link
    expect([q.body.project, q.body.model]).toEqual(["proj-test", "gemini-4-neon-high"]);
    expect(monitor.geminiCacheSummary().requests).toBe(1); expect(monitor.cacheSummary().requests).toBe(0);
  });

  test("signed out (no link record): messages and count_tokens answer the login line, and nothing is sent", async () => {   // I1
    // registerGoogle's defaults: the process's own Google auth, whose signedIn() reads the link
    // record only (no program runs). Two states: no list at all (an owned id no list holds, as a
    // committed docs-facts id is) and a list that holds the id.
    for (const rows of [null, GOOGLE_ROWS]) {
      cleanProviders(); seedGoogle(configDir, { linked: false, rows }); models._resetRegistry(); auth._resetGeminiAuth();
      client.registerGoogle({ refreshList: async () => { throw new Error("no list refresh while signed out"); } });
      expect(models.registryEntry("gemini-4-neon")).toMatchObject({ provider: "google", listed: rows !== null });
      for (const res of [await send(googleFetch()), await googleFetch()(COUNT_URL, post({ model: "gemini-4-neon", messages: [user("hi")] }))]) {
        expect(res.status).toBe(422);
        expect((await res.json()).error).toEqual({ type: "api_error", message: SIGNED_OUT, meow_provider: { provider: "google", kind: "auth", code: null } });
      }
    }
    expect(fake.requests("google")).toEqual([]);
  });

  test("a link record with no project is refused at once: nothing is sent, no program runs", async () => {   // ruling 125 M-3
    seedGoogle(configDir); models._resetRegistry(); auth._resetGeminiAuth();
    const file = path.join(configDir, "providers", "google.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), project: "" }));
    client.registerGoogle({ refreshList: async () => { throw new Error("no list refresh without a project"); } });
    const res = await send(googleFetch());
    expect(res.status).toBe(422);
    expect((await res.json()).error).toEqual({ type: "api_error", message: auth.AUTH_MESSAGES.no_project(), meow_provider: { provider: "google", kind: "terminal", code: "no_project" } });
    expect(fake.requests("google")).toEqual([]);
  });

  test("count_tokens while linked builds the request with the link's project and no token", async () => {
    seedGoogle(configDir); models._resetRegistry();
    let tokens = 0;
    client.registerGoogle({ auth: { token: async () => { tokens += 1; return "gg-1"; }, refresh: async () => true, wire: () => ({ project: "proj-test" }), signedIn: () => true }, refreshList: async () => false });
    const res = await googleFetch()(COUNT_URL, post({ model: "gemini-4-neon", messages: [user("hi")] }));
    expect(res.status).toBe(200); expect((await res.json()).input_tokens).toBeGreaterThan(0);
    expect(tokens).toBe(0); expect(fake.requests("google")).toEqual([]);
  });

  test("validateModel accepts a linked Gemini id without a probe", async () => {                // Review Focus 4
    seedGoogle(configDir); models._resetRegistry();
    const validate = await linked('"Model name cannot be empty"', { queryAnthropicApi2: () => { throw new Error("probed"); }, isModelAllowed: () => true });
    expect(await validate("gemini-4-neon", {})).toEqual({ valid: true }); expect(await validate("gemini", {})).toEqual({ valid: true });
    auth.removeLink(); expect(await validate("gemini-4-neon", {})).toEqual({ valid: false, error: SIGNED_OUT });
  });

  test("a streamed Google error after a good token is classified by the Gemini translator", async () => {
    seedGoogle(configDir); models._resetRegistry();
    client.registerGoogle({ auth: { token: async () => "gg-1", refresh: async () => true, wire: () => ({ project: "proj-test" }), signedIn: () => true }, refreshList: async () => false });
    fake.script("google", geminiReply([{ text: "" }], { finish: "MALFORMED_FUNCTION_CALL" }));
    fake.script("google", geminiReply([{ text: "fine" }]));
    const events = await sseEvents(await send(googleFetch()));
    expect(events.filter((e) => e.delta?.type === "text_delta").map((e) => e.delta.text)).toEqual(["fine"]);
    expect(fake.requests("google").length).toBe(2);
  });
});
