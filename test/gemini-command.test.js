import "./support/gemini-env.js";
// /gemini (patch 81, customize/added/src/commands/gemini-command.js): link agy's login, status,
// logout, the model list. The command runs from the built tree at MEOWCODE_SRC, like /openai's
// test; every program is a fake and every Google answer a recorded fixture, so nothing here reaches
// the real keyring, agy, Google or the real config directory.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GOOGLE_ROWS, LINK, configDir, fixture, seedGoogle } from "./support/gemini-env.js";
import { cleanProviders as clean } from "./support/openai-env.js";

const SRC = process.env.MEOWCODE_SRC ? path.resolve(process.env.MEOWCODE_SRC) : null;
const present = !!SRC && fs.existsSync(`${SRC}/meowcode-engine.js`);
const load = (rel) => import(path.join(SRC, rel));

let cmd = null, authMod = null, apiMod = null, modelsMod = null, registry = null, choice = null, monitor = null;
if (present) {
  cmd = await load("commands/gemini-command.js").catch(() => null);
  authMod = await load("meow-gemini-auth.js");
  apiMod = await load("meow-gemini-api.js");
  modelsMod = await load("meow-gemini-models.js");
  registry = await load("meow-models.js");
  choice = await load("meow-provider-choice.js");
  monitor = await load("meow-cache-monitor.js");
}

const NOW = Date.parse("2026-12-01T10:00:00Z");
const TOKEN = "gg-test-access-token", REFRESH = "gg-test-refresh-token";
const LIST = fixture("fetchAvailableModels.json");
const quotaBody = () => fixture("quota-summary.json").response.body;
const codeAssistBody = (project = "proj-test") => ({ ...fixture("load-code-assist.json").response.body, cloudaicompanionProject: project });
const keyringItem = (accessToken = TOKEN, expiresAt = NOW + 3600e3, email = "owner@example.test") => JSON.stringify({
  token: { access_token: accessToken, token_type: "Bearer", refresh_token: REFRESH, expiry: new Date(expiresAt).toISOString(), expires_in: 3600 },
  auth_method: "consumer", id_token_email: email,
});
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
const RAN = { code: null, stdout: "", stderr: "", timedOut: false, missing: false };

// The fakes /gemini takes: the programs behind the auth's `run` (secret-tool answers a fresh keyring
// item, or `opts.keyring`, a scripted result; agy answers --version with `opts.agyVersion`), and a
// Code Assist transport that answers the three methods with the recorded fixtures.
function deps(opts = {}) {
  const programs = [], requests = [];
  const run = async (name, args) => {
    programs.push([name, ...args].join(" "));
    if (name === "secret-tool") return { ...RAN, code: 0, stdout: keyringItem(), ...opts.keyring };
    if (args[0] === "--version") return { ...RAN, code: 0, stdout: `agy ${opts.agyVersion ?? "1.5.21"}\n` };
    return { ...RAN, code: 0 };
  };
  const transport = async (url, init) => {
    const method = String(url).split(":").pop();
    requests.push({ method, headers: init.headers, body: JSON.parse(init.body) });
    if (method === "loadCodeAssist") return reply(opts.loadCodeAssist ?? codeAssistBody());
    if (method === "fetchAvailableModels") return reply(opts.list ?? LIST);
    if (method === "retrieveUserQuotaSummary") return opts.quotaStatus ? reply({}, opts.quotaStatus) : reply(opts.quota ?? quotaBody());
    return reply({}, 404);
  };
  const now = () => NOW;
  // agy on PATH unless `opts.agyOnPath` is false: the auth's own lookup and /gemini login's agree
  const which = (name) => (name === "agy" && opts.agyOnPath === false ? null : `/fake/${name}`);
  const auth = authMod.createGeminiAuth({ run, which, now, platform: "linux", log() {} });
  return { run, which, transport, now, auth, settings: () => opts.settings ?? {}, programs, requests };
}
const methods = (d) => d.requests.map((r) => r.method);

describe.skipIf(!present)("/gemini on the built tree", () => {
  beforeEach(() => {
    expect(cmd, "the built tree has no commands/gemini-command.js: build with patch 81").not.toBeNull();
    clean(); authMod._resetGeminiAuth(); registry._resetRegistry(); monitor.geminiCacheMonitor.reset();
  });
  afterEach(() => { clean(); authMod._resetGeminiAuth(); registry._resetRegistry(); });

  test("login links: record, list, notice on the first link only", async () => {
    const d = deps();
    const first = await cmd.geminiCommandText(["login"], d);
    expect(first.startsWith(cmd.LINK_NOTICE)).toBe(true);
    expect(first).toContain("Linked agy's Google login (owner@example.test, Google AI Pro). Gemini models: gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen. Restart Meowcode to use them in /model and as the gemini alias.");
    expect(authMod.readLink()).toMatchObject({ version: 1, source: "agy-keyring", email: "owner@example.test", project: "proj-test", tier: "Google AI Pro", linkedAt: new Date(NOW).toISOString(), noticeShownAt: new Date(NOW).toISOString() });
    expect(modelsMod.readGoogleList().length).toBe(3);
    expect(methods(d)).toEqual(["loadCodeAssist", "fetchAvailableModels"]);
    expect(d.requests.every((r) => r.headers["user-agent"] === apiMod.GEMINI_USER_AGENT && r.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(d.requests[1].body).toEqual({ project: "proj-test" });
    const again = await cmd.geminiCommandText(["login"], deps());
    expect(again).not.toContain(cmd.LINK_NOTICE);
    expect(again.startsWith("Linked agy's Google login (owner@example.test")).toBe(true);
    expect(authMod.readLink().noticeShownAt).toBe(new Date(NOW).toISOString());
  });

  test("the notice is the spec's, word for word", () => {
    expect(cmd.LINK_NOTICE).toBe("Gemini runs on your Antigravity plan through agy's Google login. Google's Antigravity terms (section 6) call third-party use of this login a breach that can suspend the account, and suspensions have been reported. To be served at all, Meowcode's requests to Google identify as the Antigravity client, and Meowcode's system prompt goes in the first user message instead of the system instruction. Both raise the risk of action against your Google account.");
  });

  test("a later link keeps the first one's noticeShownAt", async () => {
    await cmd.geminiCommandText(["login"], deps());
    const record = authMod.readLink();
    authMod.writeLink({ ...record, noticeShownAt: "2026-11-01T00:00:00.000Z" });
    await cmd.geminiCommandText(["login"], deps());
    expect(authMod.readLink().noticeShownAt).toBe("2026-11-01T00:00:00.000Z");
  });

  test("login failures print the spec's message and link nothing", async () => {
    for (const [script, kind] of [[{ missing: true }, "keyring_missing"], [{ code: 1, stdout: "", stderr: "" }, "agy_signed_out"], [{ timedOut: true }, "keyring_locked"]]) {
      clean();
      const d = deps({ keyring: script });
      expect(await cmd.geminiCommandText(["login"], d)).toBe(authMod.AUTH_MESSAGES[kind](kind === "keyring_missing" ? "secret-tool is not installed (package libsecret)" : undefined));
      expect(authMod.readLink()).toBeNull(); expect(d.requests).toEqual([]);
    }
  });

  // Final review minor 2 (spec section 9, login step 2): agy must be on PATH before the keyring is
  // read, even when the token in it is fresh and no refresh would run agy.
  test("login without agy on PATH says so before the keyring read, and links nothing", async () => {
    const d = deps({ agyOnPath: false });
    expect(await cmd.geminiCommandText(["login"], d)).toBe(authMod.AUTH_MESSAGES.agy_missing());
    expect(d.programs).toEqual([]);                                      // neither secret-tool nor agy ran
    expect(d.requests).toEqual([]);
    expect(authMod.readLink()).toBeNull(); expect(modelsMod.readGoogleList()).toEqual([]);
  });

  test("login: a Code Assist failure says so, and links nothing", async () => {
    const d = deps();
    d.transport = async () => reply({}, 403);
    const text = await cmd.geminiCommandText(["login"], d);
    expect(text).toBe("Couldn't read the account from Google (HTTP 403). Nothing was linked.");
    expect(authMod.readLink()).toBeNull(); expect(modelsMod.readGoogleList()).toEqual([]);
  });

  test("login with no project says so and writes no link and no list", async () => {
    for (const loadCodeAssist of [{}, { cloudaicompanionProject: "" }, { cloudaicompanionProject: { id: 3 } }]) {
      const d = deps({ loadCodeAssist });
      expect(await cmd.geminiCommandText(["login"], d)).toBe("Google returned no Code Assist project for this account. Open agy once so it sets one up, then run /gemini login.");
      expect(authMod.readLink()).toBeNull(); expect(modelsMod.readGoogleList()).toEqual([]);
      expect(methods(d)).toEqual(["loadCodeAssist"]);   // the model list is not asked for
    }
  });

  test("login with an empty model list writes no list, keeps the cached one, and still links", async () => {
    seedGoogle(configDir, { linked: false });
    const d = deps({ list: { groupedModels: {}, models: {} } });
    const text = await cmd.geminiCommandText(["login"], d);
    expect(modelsMod.readGoogleList().map((r) => r.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
    expect(authMod.readLink()).toMatchObject({ project: "proj-test" });
    expect(text).toContain("Gemini models: gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen.");
    clean();
    expect(await cmd.geminiCommandText(["login"], deps({ list: { groupedModels: {}, models: {} } }))).toContain("Google listed no Gemini models for this account yet");
    expect(modelsMod.readGoogleCache()).toBeNull();
  });

  test("the link record holds no token and nothing prints one", async () => {
    const outputs = [await cmd.geminiCommandText(["login"], deps()), await cmd.geminiCommandText(["status"], deps()), await cmd.geminiCommandText(["models"], deps()), await cmd.geminiCommandText(["models", "--refresh"], deps())];
    const files = fs.readdirSync(path.join(configDir, "providers")).map((f) => fs.readFileSync(path.join(configDir, "providers", f), "utf8"));
    for (const text of [...outputs, ...files]) { expect(text).not.toContain(TOKEN); expect(text).not.toContain(REFRESH); }
    for (const text of outputs.slice(1)) expect(text).not.toContain("owner@example.test@");
  });

  test("status: the link, the token, the quota, the session's cache, the User-Agent, the risk", async () => {
    await cmd.geminiCommandText(["login"], deps());
    const d = deps();
    const s = await cmd.geminiCommandText(["status"], d);
    expect(s).toContain("Linked: owner@example.test (Google AI Pro), project proj-test");
    expect(s).toMatch(/Token: valid for \d+ min; agy refreshes it/);
    expect(s).toContain("Token: valid for 60 min; agy refreshes it");
    expect(s).toContain("Quota (Gemini models): weekly 98.1% left, resets 2026-12-08T10:11:16Z; 5-hour 92.5% left, resets 2026-12-01T15:11:16Z");
    expect(s).toContain("This session: no Gemini requests yet"); expect(s).toContain("An effort change costs one uncached request.");
    expect(s).toContain(`Requests identify as Antigravity: ${apiMod.GEMINI_USER_AGENT}`);
    expect(s).not.toContain("installed agy is");
    expect(s).toContain("Google's terms forbid third-party use of this login; identifying as Antigravity and sending the system prompt in the first user message raise the risk of action against the account.");
    expect(methods(d)).toEqual(["retrieveUserQuotaSummary"]);
    expect(d.requests[0].body).toEqual({ project: "proj-test" });
    expect(await cmd.geminiCommandText(["status"], deps({ agyVersion: "1.5.30" }))).toContain(`${apiMod.GEMINI_USER_AGENT} (installed agy is 1.5.30)`);
    expect(await cmd.geminiCommandText([], deps())).toBe(s);   // a bare /gemini is the status
  });

  test("status: this session's cache rate, from Gemini's monitor", () => {
    expect(cmd.sessionText(null)).toBe("This session: no Gemini requests yet");
    expect(cmd.sessionText({ requests: 12, inputTokens: 412000, cachedTokens: 398000, hitRate: 398000 / 412000 })).toBe("This session: 12 Gemini requests, 398,000 of 412,000 input tokens cached (97%)");
    expect(cmd.sessionText({ requests: 1, inputTokens: 0, cachedTokens: 0, hitRate: null })).toBe("This session: 1 Gemini request, no cache rate yet");
    expect(cmd.quotaText([])).toBe("Quota: unavailable (Google listed no Gemini quota)");
    expect(cmd.quotaText([{ window: "monthly", remaining: 0.5, resetTime: null }])).toBe("Quota (Gemini models): monthly 50.0% left");
  });

  test("status when the quota call fails says unavailable, and the rest still shows", async () => {
    seedGoogle(configDir);
    const s = await cmd.geminiCommandText(["status"], deps({ quotaStatus: 500 }));
    expect(s).toContain("Quota: unavailable (HTTP 500)");
    expect(s).toContain("Token: valid for 60 min");
    expect(s).toContain("Requests identify as Antigravity");
  });

  test("status when agy's login can't be read says why, with no quota call", async () => {
    seedGoogle(configDir);
    const d = deps({ keyring: { timedOut: true } });
    const s = await cmd.geminiCommandText(["status"], d);
    expect(s).toContain("Linked: owner@example.test (Google AI Pro), project proj-test");
    expect(s).toContain("Token: unavailable (The keyring is locked. Unlock it (your desktop session's login keyring), then try again)");
    expect(s).toContain("Quota: unavailable (no token)");
    expect(d.requests).toEqual([]);
  });

  test("status and models when not linked", async () => {
    const text = "Gemini is not linked. Run /gemini login to link agy's Google login.";
    expect(await cmd.geminiCommandText(["status"], deps())).toBe(text);
    expect(await cmd.geminiCommandText(["models"], deps())).toBe(text);
    expect(await cmd.geminiCommandText(["models", "--refresh"], deps())).toBe(text);
  });

  test("logout unlinks and removes the list", async () => {
    await cmd.geminiCommandText(["login"], deps());
    expect(await cmd.geminiCommandText(["logout"], deps())).toBe("Unlinked agy's Google login. agy stays signed in; Meowcode no longer reads it.");
    expect(authMod.readLink()).toBeNull(); expect(modelsMod.readGoogleList()).toEqual([]);
    expect(fs.existsSync(modelsMod.googleListFile())).toBe(false);
    expect(await cmd.geminiCommandText(["logout"], deps())).toBe("Gemini is not linked.");
  });

  const MODEL_LINES = [
    "gemini-4-neon  Gemini 4 Neon  levels low/medium/high/xhigh (default high)  window 1,048,576  image yes pdf yes  facts yes  subagents no",
    "gemini-4-carbon  Gemini 4 Carbon  levels low/medium/high (default medium)  window 1,048,576  image yes pdf yes  facts yes  subagents no",
    "gemini-4-hydrogen  Gemini 4 Hydrogen  levels low/medium/high/xhigh (default high)  window 1,048,576  image yes pdf yes  facts yes  subagents no",
  ];

  test("models lists the cached rows with no request; --refresh fetches first", async () => {
    seedGoogle(configDir);
    const d = deps();
    expect(await cmd.geminiCommandText(["models"], d)).toBe(MODEL_LINES.join("\n"));
    expect(d.requests).toEqual([]);
    const next = structuredClone(LIST);
    next.groupedModels["gemini-4-neon"].displayName = "Gemini 4 Neon Renamed";
    const r = deps({ list: next });
    const out = await cmd.geminiCommandText(["models", "--refresh"], r);
    expect(methods(r)).toEqual(["fetchAvailableModels"]);
    expect(out.split("\n").map((l) => l.split("  ")[0])).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
    expect(out).toContain("gemini-4-neon  Gemini 4 Neon Renamed  levels");
    expect(modelsMod.readGoogleList()[0].displayName).toBe("Gemini 4 Neon Renamed");
  });

  test("models --refresh forces a list younger than an hour, and a failure shows the cached one with why", async () => {
    seedGoogle(configDir, { fetchedAt: NOW });
    const young = deps();
    await cmd.geminiCommandText(["models", "--refresh"], young);
    expect(methods(young)).toEqual(["fetchAvailableModels"]);
    const failing = deps();
    failing.transport = async () => reply({}, 500);
    const out = await cmd.geminiCommandText(["models", "--refresh"], failing);
    expect(out.split("\n").slice(0, 3)).toEqual(MODEL_LINES);
    expect(out).toContain("Couldn't refresh the list (HTTP 500).");
    const empty = await cmd.geminiCommandText(["models", "--refresh"], deps({ list: { groupedModels: {}, models: {} } }));
    expect(empty).toContain("Couldn't refresh the list (Google sent no models, so the cached list stays).");
    expect(empty.split("\n").slice(0, 3)).toEqual(MODEL_LINES);
  });

  test("models: no cached list says how to fetch it", async () => {
    seedGoogle(configDir, { rows: null });
    expect(await cmd.geminiCommandText(["models"], deps())).toBe("No Gemini models are cached yet. /gemini models --refresh fetches them.");
  });

  test("models: the subagents column follows Subagent providers and the docs facts", async () => {
    seedGoogle(configDir);
    const allowed = deps({ settings: { subagentProviders: ["openai", "google"] } });
    expect((await cmd.geminiCommandText(["models"], allowed)).split("\n")[0]).toContain("facts yes  subagents yes");   // the docs facts are committed for the three ids
    const row = { ...GOOGLE_ROWS[0] };
    expect(cmd.modelLine(row, { subagents: true })).toContain("facts yes  subagents yes");
    expect(cmd.modelLine(row, { subagents: false })).toContain("facts yes  subagents no");
    expect(cmd.modelLine({ ...row, id: "gemini-4-argon" }, { subagents: true })).toContain("facts no  subagents no");   // an id the docs facts don't hold
    expect(cmd.modelLine({ ...row, imageInput: false, pdfInput: false }, { subagents: false })).toContain("image no pdf no");
  });

  test("an unknown word, or a word past a subcommand, prints the usage", async () => {
    expect(cmd.USAGE).toBe("Usage: /gemini [login | status | logout | models [--refresh]]");
    const d = deps();
    for (const words of [["nope"], ["login", "--new"], ["status", "now"], ["logout", "x"], ["models", "--fresh"], ["models", "--refresh", "x"], ["--refresh"]]) expect(await cmd.geminiCommandText(words, d)).toBe(cmd.USAGE);
    expect(d.requests).toEqual([]); expect(d.programs).toEqual([]);
  });

  describe("the command's call", () => {
    const run = async (args) => {
      const told = [];
      const el = await cmd.call((v, o) => told.push([v, o]), {}, args);
      return { el, told };
    };
    test("login, status and models --refresh return the one-line waiting panel and do nothing before it is shown", async () => {
      seedGoogle(configDir);
      for (const [args, line] of [["login", "Linking agy's Google login\u2026"], ["status", "Reading Google's quota\u2026"], ["", "Reading Google's quota\u2026"], ["models --refresh", "Listing Gemini models\u2026"]]) {
        const { el, told } = await run(args);
        expect(el.props).toMatchObject({ line, work: expect.any(Function), failure: expect.any(String), onDone: expect.any(Function) });
        expect(told).toEqual([]);
      }
      expect(authMod.readLink()).toMatchObject({ email: LINK.email });   // untouched
    });
    test("logout, models and the usage answer at once through onDone, as a system message", async () => {
      seedGoogle(configDir);
      const models = await run("models");
      expect(models.el).toBeNull(); expect(models.told).toEqual([[MODEL_LINES.join("\n"), { display: "system" }]]);
      for (const args of ["nope", "models x", "login now"]) expect((await run(args)).told).toEqual([[cmd.USAGE, { display: "system" }]]);
      expect((await run("logout")).told).toEqual([["Unlinked agy's Google login. agy stays signed in; Meowcode no longer reads it.", { display: "system" }]]);
      expect((await run("logout")).told).toEqual([["Gemini is not linked.", { display: "system" }]]);
    });
    test("a panel's work is the command's text", async () => {
      const { el } = await run("models --refresh");   // not linked: no program, no request
      expect(await el.props.work()).toBe("Gemini is not linked. Run /gemini login to link agy's Google login.");
    });
  });

  // ---- the default auth: one instance for the process, so login and logout must drop its memo ----------

  describe("forget() on the default auth", () => {
    let bin, item, saved;
    const setItem = (accessToken, email) => fs.writeFileSync(item, keyringItem(accessToken, Date.now() + 3600e3, email));
    beforeEach(() => {
      bin = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-command-"));
      item = path.join(bin, "item.json");
      fs.writeFileSync(path.join(bin, "secret-tool"), `#!/bin/sh\ncat '${item}'\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "agy 1.5.30"; fi\nexit 0\n`, { mode: 0o755 });
      saved = [process.env.MEOWCODE_SECRET_TOOL, process.env.MEOWCODE_AGY];
      process.env.MEOWCODE_SECRET_TOOL = path.join(bin, "secret-tool"); process.env.MEOWCODE_AGY = path.join(bin, "agy");
      authMod._resetGeminiAuth();
    });
    afterEach(() => {
      for (const [key, value] of [["MEOWCODE_SECRET_TOOL", saved[0]], ["MEOWCODE_AGY", saved[1]]]) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      authMod._resetGeminiAuth();
      fs.rmSync(bin, { recursive: true, force: true });
    });
    const transport = () => deps().transport;

    test("login drops what the default auth held, so an old token never goes to the new account's project", async () => {
      seedGoogle(configDir);
      setItem("tok-old");
      expect(await authMod.geminiAuth.token()).toBe("tok-old");   // memoized, and fresh for an hour
      setItem("tok-new", "other@example.test");
      const text = await cmd.geminiCommandText(["login"], { transport: transport(), now: Date.now });
      expect(text).toContain("Linked agy's Google login (other@example.test, Google AI Pro)");
      expect(await authMod.geminiAuth.token()).toBe("tok-new");
    });

    test("logout drops it too", async () => {
      seedGoogle(configDir);
      setItem("tok-old");
      expect((await authMod.geminiAuth.login()).accessToken).toBe("tok-old");
      await cmd.geminiCommandText(["logout"], {});
      setItem("tok-next");
      expect((await authMod.geminiAuth.login()).accessToken).toBe("tok-next");
    });

    test("with the real program runner, status reads agy --version (agy's output is read only for that)", async () => {
      seedGoogle(configDir);
      setItem(TOKEN);
      const text = await cmd.geminiCommandText(["status"], { transport: transport() });
      expect(text).toContain(`${apiMod.GEMINI_USER_AGENT} (installed agy is 1.5.30)`);
      expect(text).toContain("Quota (Gemini models): weekly 98.1% left");
    });

    test("with agy gone, status says nothing about its version", async () => {
      seedGoogle(configDir);
      setItem(TOKEN);
      process.env.MEOWCODE_AGY = path.join(bin, "no-such-agy");
      authMod._resetGeminiAuth();
      const text = await cmd.geminiCommandText(["status"], { transport: transport() });
      expect(text).not.toContain("installed agy is");
      expect(text).toContain("Requests identify as Antigravity");
    });
  });

  // ---- the registry follows every list write at once (controller B2) -------------------------------

  describe("the picker reflects each list write at once", () => {
    // a session that started linked, with no list yet: the snapshot is frozen as signed in
    const startLinked = () => { seedGoogle(configDir, { rows: null }); registry._resetRegistry(); expect(registry.signedInAtStart("google")).toBe(true); };
    const picker = () => choice.foreignPickerRows([]).filter((row) => row.value.startsWith("gemini-")).map((row) => row.value);

    test("login", async () => {
      startLinked();
      expect(picker()).toEqual([]);
      await cmd.geminiCommandText(["login"], deps());
      expect(picker()).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
    });
    test("models --refresh: a row added, a row dropped", async () => {
      seedGoogle(configDir); registry._resetRegistry(); expect(registry.signedInAtStart("google")).toBe(true);
      expect(picker()).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
      const next = structuredClone(LIST);
      delete next.groupedModels["gemini-4-carbon"];
      next.groupedModels["gemini-4-argon"] = structuredClone(next.groupedModels["gemini-4-neon"]);
      for (const level of ["low", "medium", "high", "xhigh"]) next.models[`gemini-4-argon-${level}`] = structuredClone(next.models[`gemini-4-neon-${level}`]);
      next.agentModelSorts = [{ groups: [{ modelIds: ["gemini-4-argon-high"] }] }];
      await cmd.geminiCommandText(["models", "--refresh"], deps({ list: next }));
      expect(picker()).toEqual(["gemini-4-argon", "gemini-4-hydrogen", "gemini-4-neon"]);   // the sort names argon; the others follow by key
      expect(registry.registryEntry("gemini-4-carbon").listed).toBe(false);   // owned, unlisted: refused, never sent elsewhere
    });
    test("logout", async () => {
      seedGoogle(configDir); registry._resetRegistry(); expect(registry.signedInAtStart("google")).toBe(true);
      expect(picker().length).toBe(3);
      await cmd.geminiCommandText(["logout"], deps());
      expect(picker()).toEqual([]);
      expect(registry.foreignProviderOf("gemini-4-neon")).toBe("google");   // still Google's, never routed elsewhere
    });
  });

  test("status and models show a dropped gemini target with the restart hint", async () => {
    seedGoogle(configDir);
    registry.setForeignSettingsReader(() => ({}));
    try {
      expect(registry.aliasTarget("gemini")).toBe("gemini-4-neon");   // frozen for the process
      const next = structuredClone(LIST);
      delete next.groupedModels["gemini-4-neon"];
      await cmd.geminiCommandText(["models", "--refresh"], deps({ list: next }));
      const hint = "gemini: gemini-4-neon is no longer on your account's list; restart Meowcode to re-pick.";
      expect(await cmd.geminiCommandText(["models"], deps())).toContain(hint);
      expect(await cmd.geminiCommandText(["status"], deps())).toContain(hint);
      expect(await cmd.geminiCommandText(["models"], deps())).not.toContain("gemini-4-neon  ");
    } finally { registry.setForeignSettingsReader(null); }
  });

  test("no hint while the target is listed", async () => {
    seedGoogle(configDir);
    registry.setForeignSettingsReader(() => ({}));
    try {
      expect(registry.aliasTarget("gemini")).toBe("gemini-4-neon");
      expect(await cmd.geminiCommandText(["models"], deps())).not.toContain("re-pick");
    } finally { registry.setForeignSettingsReader(null); }
  });
});

test("the module is ASCII, as the added modules are", () => {
  const text = fs.readFileSync(new URL("../customize/added/src/commands/gemini-command.js", import.meta.url), "utf8");
  expect(/[^\x00-\x7f]/.test(text)).toBe(false);
});
