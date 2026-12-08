import "./support/openai-env.js";
// /openai (patch 81, customize/added/src/commands/openai-command.js): where the command is
// registered, the text of every subcommand, and what the subcommands do against the local fake
// (test/support/fake-openai.js): refresh and show the model list, sign out (revoke, clear the
// tokens, end the GPT requests in flight), and a sign-in whose URL carries the saved ID token.
// The command runs from the built tree at MEOWCODE_SRC. Nothing here reaches the real OpenAI or the
// real config directory.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { CLIENT, MODELS_JSON, ROWS, cleanProviders, configDir, seedOpenAI } from "./support/openai-env.js";
import { startFakeOpenAI } from "./support/fake-openai.js";
import { oaStream, oaText } from "./support/openai-stream.js";
import { MSG_URL, post, sseEvents, user } from "./support/fake-provider.js";
import patch from "../customize/patches/81-openai-command.js";
import { roundTrip } from "./support/patch-tree.js";

const SRC = process.env.MEOWCODE_SRC ? path.resolve(process.env.MEOWCODE_SRC) : null;
const ENGINE = "meowcode-engine.js";
const present = !!SRC && fs.existsSync(`${SRC}/${ENGINE}`);

// The engine without patch 81: the two definitions and both places each is named in upstream's lists.
// /gemini goes first (its definition sits behind /openai's), then /openai.
function unpatchOpenai(text) {
  const out = text.replace(/^var geminiCommand = \{\n(?:  [^\n]*\n)*\};\n/m, "").replaceAll("geminiCommand, ", "")
    .replace(/^var openaiCommand = \{\n(?:  [^\n]*\n)*\};\n/m, "").replaceAll("openaiCommand, ", "");
  if (out.includes("openaiCommand") || out.includes("geminiCommand")) throw new Error("the engine still holds some of patch 81 after taking it out");
  return out;
}

const saved = Object.fromEntries(["MEOWCODE_OPENAI_API_BASE", "MEOWCODE_OPENAI_AUTH_BASE"].map((key) => [key, process.env[key]]));
let fake = null, cmd = null, models = null, auth = null, registry = null, fetchMod = null, seam = null, settings = null;
if (present) {
  cmd = await import(path.join(SRC, "commands/openai-command.js")).catch(() => null);
  models = await import(path.join(SRC, "meow-openai-models.js"));
  auth = await import(path.join(SRC, "meow-openai-auth.js"));
  registry = await import(path.join(SRC, "meow-models.js"));
  fetchMod = await import(path.join(SRC, "meow-provider-fetch.js"));
  seam = await import(path.join(SRC, "meow-provider-seam.js"));
  settings = await import(path.join(SRC, "meow-subagent-settings.js"));
}
const s = (ms) => Math.floor(ms / 1000);
const FIXED_NOW = 1_800_000_000_000;

describe.skipIf(!present)("/openai on the built tree", () => {
  beforeAll(async () => {
    expect(cmd, "the built tree has no commands/openai-command.js: build with patch 81").not.toBeNull();
    fake = await startFakeOpenAI();
    process.env.MEOWCODE_OPENAI_API_BASE = fake.apiBase;
    process.env.MEOWCODE_OPENAI_AUTH_BASE = fake.authBase;
  });
  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await fake?.close();
  });
  beforeEach(() => { cleanProviders(); registry._resetRegistry(); fake.reset(); });
  afterEach(() => { cleanProviders(); registry._resetRegistry(); });

  // What a subcommand ends by telling: [text, options], through onDone (the text subcommands) or
  // through the panel's work (models, logout), which the panel hands to onDone as a system message.
  const tell = async (args) => {
    const told = [];
    const el = await cmd.call((v, o) => told.push([v, o]), {}, args);
    return el ? [await el.props.work(), { display: "system" }] : told.at(-1);
  };

  test("registered right after /cat", () => roundTrip(patch, { src: SRC, files: [ENGINE], patchId: "openai-command", unpatch: unpatchOpenai }), 120000);

  test("/gemini is registered right after /openai, in the command list and the interactive set, as a local-jsx command that needs ink", () => {
    const text = fs.readFileSync(path.join(SRC, ENGINE), "utf8");
    expect(text.split("catCommand, openaiCommand, geminiCommand, ").length - 1).toBe(2);
    expect(/^var geminiCommand = \{\n  type: "local-jsx",\n  name: "gemini",\n  description: "[^"\n]+",\n  argumentHint: "\[login\|status\|logout\|models\]",\n  requires: \{ ink: true \},\n  load: \(\) => import\("[^"\n]*commands\/gemini-command\.js"\)\n\};\n/m.test(text)).toBe(true);
    expect(text.indexOf("\nvar openaiCommand = {")).toBeLessThan(text.indexOf("\nvar geminiCommand = {"));
  });

  test("the patch's assert refuses an engine where /openai or /gemini is missing or has moved off /cat", async () => {
    const { treeFrom, removeTrees } = await import("./support/patch-tree.js");
    const { AnchorMissing } = await import("../tools/fork/lib/patch.js");
    const text = fs.readFileSync(path.join(SRC, ENGINE), "utf8");
    const trees = [treeFrom(SRC, { [ENGINE]: unpatchOpenai(text) }), treeFrom(SRC, { [ENGINE]: text.replace("catCommand, openaiCommand, ", "openaiCommand, catCommand, ") })];
    // /gemini alone missing (its definition, or its name in either list), or ahead of /openai
    const geminiBlock = /^var geminiCommand = \{\n(?:  [^\n]*\n)*\};\n/m.exec(text)[0];
    trees.push(treeFrom(SRC, { [ENGINE]: text.replace(geminiBlock, "") }));
    trees.push(treeFrom(SRC, { [ENGINE]: text.replace("openaiCommand, geminiCommand, ", "openaiCommand, ") }));
    trees.push(treeFrom(SRC, { [ENGINE]: text.replace("openaiCommand, geminiCommand, ", "geminiCommand, openaiCommand, ") }));
    // a second definition (a patch applied twice some other way) is refused too
    const block = /^var openaiCommand = \{\n(?:  [^\n]*\n)*\};\n/m.exec(text)[0];
    trees.push(treeFrom(SRC, { [ENGINE]: text.replace(block, block + block) }));
    try {
      for (const tree of trees) await expect(patch.assert(tree)).rejects.toBeInstanceOf(AnchorMissing);
      await expect(patch.assert(trees.at(-1))).rejects.toThrow(/defined 2 times/);
      await expect(patch.assert(trees[2])).rejects.toThrow(/geminiCommand definition missing/);
    } finally { removeTrees(trees); }
  }, 120000);

  test("status, signed out and signed in", () => {
    const { statusText } = cmd;
    expect(statusText({ store: null })).toBe("Not signed in to ChatGPT. Run /openai login.");
    seedOpenAI(configDir, { expiresAt: 1_800_000_000 + 1800 });
    expect(statusText({ store: auth.readStore(), now: 1_800_000_000_000, target: "gpt-6.2-sol", modelCache: { fetchedAt: 1_800_000_000 - 600, rows: ROWS },
      summary: { requests: 12, keys: 2, inputTokens: 412000, cachedTokens: 398000, hitRate: 398000 / 412000 } })).toBe([
      "Signed in to ChatGPT as test@example.com", "Using ChatGPT plan. Manage usage: https://chatgpt.com/settings/usage", "Access token valid for 30 min (refreshed automatically)",
      "gpt: gpt-6.2-sol", "Models: 2 on your plan, listed 10 min ago", "This session: 12 GPT requests, 412,000 input tokens, 398,000 cached (97%)",
      "A mid-session /effort change costs one uncached request."].join("\n"));
  });

  test("status: an expired token, no gpt target, no list, no requests, a list hours old, a first request", () => {
    const { statusText } = cmd;
    const at = (over) => { cleanProviders(); seedOpenAI(configDir, over); return auth.readStore(); };
    const lines = (text) => text.split("\n");
    const expired = statusText({ store: at({ expiresAt: s(FIXED_NOW) - 5 }), now: FIXED_NOW, summary: { requests: 0, hitRate: null } });
    expect(lines(expired)).toContain("Access token expired; the next GPT request refreshes it");
    expect(lines(expired)).toContain("gpt: no model yet (run /openai models)");
    expect(lines(expired)).toContain("Models: none listed yet (run /openai models)");
    expect(lines(expired)).toContain("This session: no GPT requests yet");
    // inside the auth's own expiry margin a token counts as expired
    expect(statusText({ store: at({ expiresAt: s(FIXED_NOW) + 30 }), now: FIXED_NOW })).toContain("Access token expired");
    const old = statusText({ store: at({}), now: FIXED_NOW, modelCache: { fetchedAt: s(FIXED_NOW) - 3 * 3600 - 59, rows: ROWS.slice(0, 1) },
      summary: { requests: 1, keys: 1, inputTokens: 0, cachedTokens: 0, hitRate: null } });
    expect(lines(old)).toContain("Models: 1 on your plan, listed 3 h ago");
    expect(lines(old)).toContain("This session: 1 GPT request, no cache rate yet");
    // a signed-out record (the registration kept) is not signed in
    expect(statusText({ store: at({ signedIn: false }), now: FIXED_NOW })).toBe("Not signed in to ChatGPT. Run /openai login.");
  });

  test("models, logout and login copy", () => {
    const { modelsText, logoutText, loginResultText, NOTICE, USAGE } = cmd;
    expect(modelsText({ rows: ROWS, target: "gpt-6-luna", refreshed: true })).toBe(["GPT models on your ChatGPT plan",
      "gpt-6.2-sol  GPT-6.2-Sol  500k  low* medium high xhigh max", "gpt-6-luna  GPT-6-Luna  272k  low medium* high xhigh max  (gpt)", "Listed now."].join("\n"));
    expect(modelsText({ rows: ROWS.slice(0, 1), target: null, refreshed: false, why: "HTTP 500", fetchedAt: s(FIXED_NOW) - 7200, now: FIXED_NOW }).split("\n").at(-1))
      .toBe("Couldn't refresh the list (HTTP 500); showing the one from 2 h ago.");
    expect(logoutText({ wasSignedIn: true, revoked: false, why: "HTTP 500" })).toBe("Signed out of ChatGPT. Revoking it at OpenAI didn't work (HTTP 500); the local tokens are cleared.");
    expect(logoutText({ wasSignedIn: true, revoked: true })).toBe("Signed out of ChatGPT. The sign-in was revoked at OpenAI.");
    expect(logoutText({ wasSignedIn: false, revoked: false })).toBe("Not signed in to ChatGPT.");
    expect(loginResultText({ ok: true, email: "test@example.com", clientId: CLIENT, models: 2 })).toBe("Signed in to ChatGPT as test@example.com. Using ChatGPT plan.\n2 GPT model(s) on your plan. Restart Meowcode to apply this to /model and the gpt alias.");
    expect(loginResultText({ ok: false, reason: "The sign-in was cancelled." })).toBe("ChatGPT sign-in failed: The sign-in was cancelled.");
    expect(cmd.NOTICE_HINT).toBe("enter Continue with ChatGPT · esc cancel");
    expect(cmd.waitingLines("https://x/y")).toEqual(["Opening your browser to sign in with ChatGPT. If it doesn't open, go to:", "https://x/y", "Waiting for the sign-in (10 minutes). esc cancels."]);
    expect(USAGE).toBe("Usage: /openai login [--new] | status | logout | models");
    expect(NOTICE).toEqual({ title: "You're using your ChatGPT plan",
      body: "GPT models in Meowcode run on your ChatGPT plan and count toward its usage limits, as in Codex. Manage usage: https://chatgpt.com/settings/usage", action: "Continue with ChatGPT" });
  });

  test("call: text subcommands answer through onDone", async () => {
    const { call } = cmd;
    seedOpenAI(configDir); const said = []; const onDone = (v, o) => said.push([v, o]);   // its own seed: no reliance on the previous test
    await call(onDone, {}, "nope"); await call(onDone, {}, "");
    expect(said[0]).toEqual(["Usage: /openai login [--new] | status | logout | models", { display: "system" }]);
    expect(said[1][1]).toEqual({ display: "system" }); expect(said[1][0]).toMatch(/^Signed in to ChatGPT as test@example\.com\n/);
  });

  test("call: anything past a subcommand, or a flag it does not take, answers the usage", async () => {
    seedOpenAI(configDir); const said = [];
    for (const args of ["status now", "models x", "logout --new", "login --old", "login --new now", "--new"]) await cmd.call((v) => said.push(v), {}, args);
    expect(said).toEqual(Array(6).fill(cmd.USAGE));
    expect(fake.requests("models").length + fake.requests("revoke").length).toBe(0);
    expect(auth.activeRecord(auth.readStore()).refresh_token).toBe("rt-1");
  });

  test("call: login returns the panel with --new and the first-sign-in notice as props", async () => {
    const said = [];
    const panel = async (args) => { const el = await cmd.call((v) => said.push(v), {}, args); return el?.props ?? null; };
    // an empty store: the first sign-in, so the notice comes first
    expect(await panel("login")).toMatchObject({ fresh: false, notice: true, onDone: expect.any(Function) });
    expect(await panel("login --new")).toMatchObject({ fresh: true, notice: true });
    // a seeded store: a later sign-in starts at once
    seedOpenAI(configDir);
    expect(await panel("login")).toMatchObject({ fresh: false, notice: false });
    expect(await panel("login --new")).toMatchObject({ fresh: true, notice: false });
    // signed out, the registration kept: still not the first sign-in
    cleanProviders(); seedOpenAI(configDir, { signedIn: false });
    expect(await panel("login")).toMatchObject({ fresh: false, notice: false });
    expect(said).toEqual([]);   // nothing starts until the panel mounts
    expect(cmd.isFirstSignIn(null)).toBe(true);
    expect(cmd.isFirstSignIn({ accounts: {} })).toBe(true);
  });

  describe("createLoginFlow", () => {
    // a stand-in for startLogin: the session it makes, and the calls it saw
    const standIn = () => {
      const seen = { starts: 0, opened: 0, cancelled: 0 };
      let release, finishLogin;
      const gate = new Promise((resolve) => { release = resolve; });
      const done = new Promise((resolve) => { finishLogin = resolve; });
      const start = async () => { seen.starts++; await gate; return { shown: "https://shown/", done, cancel: () => { seen.cancelled++; finishLogin({ ok: false, reason: "The sign-in was cancelled." }); }, open: async () => { seen.opened++; return true; } }; };
      return { seen, start, release, finishLogin };
    };

    test("a second Enter before the screen has changed starts nothing more", async () => {
      const t = standIn(), changes = [], told = [];
      const flow = cmd.createLoginFlow({ start: t.start, onChange: (...a) => changes.push(a), onDone: (...a) => told.push(a) });
      expect([flow.begin(), flow.begin(), flow.begin()]).toEqual([true, false, false]);
      t.release(); await Bun.sleep(10);
      expect(flow.begin()).toBe(false);   // and not once it waits either
      expect(t.seen).toEqual({ starts: 1, opened: 1, cancelled: 0 });
      expect(changes).toEqual([["starting"], ["waiting", "https://shown/"]]);
      t.finishLogin({ ok: true, email: "a@b.c", clientId: CLIENT, models: 1 }); await Bun.sleep(10);
      expect(told).toEqual([[cmd.loginResultText({ ok: true, email: "a@b.c", clientId: CLIENT, models: 1 }), { display: "system" }]]);
    });

    test("esc while it starts: the session that arrives is cancelled, never opened, and onDone is called once", async () => {
      const t = standIn(), told = [];
      const flow = cmd.createLoginFlow({ start: t.start, onDone: (...a) => told.push(a) });
      flow.begin(); flow.cancel();
      expect(told).toEqual([["ChatGPT sign-in failed: The sign-in was cancelled.", { display: "system" }]]);
      t.release(); await Bun.sleep(10);
      expect(t.seen).toEqual({ starts: 1, opened: 0, cancelled: 1 });
      expect(told.length).toBe(1);
    });

    test("esc while it waits cancels the session; closing the panel stops it; a start that fails answers once", async () => {
      const t = standIn(), told = [];
      const flow = cmd.createLoginFlow({ start: t.start, onDone: (...a) => told.push(a) });
      flow.begin(); t.release(); await Bun.sleep(10);
      flow.cancel(); await Bun.sleep(10);
      expect(t.seen.cancelled).toBe(1); expect(told.map((x) => x[0])).toEqual(["ChatGPT sign-in failed: The sign-in was cancelled."]);
      const t2 = standIn(), told2 = [];
      const flow2 = cmd.createLoginFlow({ start: t2.start, onDone: (...a) => told2.push(a) });
      flow2.begin(); t2.release(); await Bun.sleep(10);
      flow2.close(); await Bun.sleep(10);
      expect(t2.seen.cancelled).toBe(1); expect(told2).toEqual([]);   // the panel is gone: nobody to tell
      const told3 = [];
      const flow3 = cmd.createLoginFlow({ start: async () => { throw new Error("no route to OpenAI"); }, onDone: (...a) => told3.push(a) });
      flow3.begin(); await Bun.sleep(10);
      expect(told3).toEqual([["ChatGPT sign-in failed: Couldn't start it (no route to OpenAI).", { display: "system" }]]);
    });
  });

  test("call: models and logout return a one-line panel that does the work; the text subcommands answer at once", async () => {
    seedOpenAI(configDir);
    const told = [];
    const onDone = (...a) => told.push(a);
    const models = await cmd.call(onDone, {}, "models");
    const logout = await cmd.call(onDone, {}, "logout");
    expect(models.props).toMatchObject({ line: "Listing GPT models on your ChatGPT plan...", work: expect.any(Function), onDone });
    expect(logout.props).toMatchObject({ line: "Signing out of ChatGPT...", work: expect.any(Function), onDone });
    expect(told).toEqual([]);   // nothing has run yet: the panel runs it when it mounts
    expect(fake.requests("models").length + fake.requests("revoke").length).toBe(0);
    expect(auth.isSignedIn(auth.readStore())).toBe(true);
    for (const args of ["status", "", "nope", "login"]) {
      const el = await cmd.call(onDone, {}, args);
      expect(el === null || el.props.work === undefined, args).toBe(true);
    }
  });

  describe("runWork", () => {
    test("tells onDone once with the work's text as a system message", async () => {
      const told = [];
      cmd.runWork({ work: async () => "all done", failure: "Couldn't", onDone: (...a) => told.push(a) });
      expect(told).toEqual([]);
      await Bun.sleep(10);
      expect(told).toEqual([["all done", { display: "system" }]]);
    });
    test("a work that throws says so; a panel that has gone is not told", async () => {
      const told = [];
      cmd.runWork({ work: async () => { throw new Error("lock busy"); }, failure: "Couldn't sign out", onDone: (...a) => told.push(a) });
      await Bun.sleep(10);
      expect(told).toEqual([["Couldn't sign out (lock busy).", { display: "system" }]]);
      const gone = []; let ran = false;
      const run = cmd.runWork({ work: async () => { await Bun.sleep(20); ran = true; return "late"; }, failure: "x", onDone: (...a) => gone.push(a) });
      run.close(); await Bun.sleep(50);
      expect(ran).toBe(true);   // closing the panel never stops the work (a revoke, a refresh) ...
      expect(gone).toEqual([]); // ... it only stops telling
    });
  });

  test("models: asks for a token (refreshing a due one), lists, writes the cache and reloads the registry", async () => {
    seedOpenAI(configDir, { expiresAt: s(Date.now()) + 10, rows: ROWS.slice(0, 1), fetchedAt: s(Date.now()) - 7200 });   // the token is due, the list old
    registry.reloadForeignList();
    expect(registry.listedEntries("openai").map((e) => e.id)).toEqual(["gpt-6.2-sol"]);
    let said = null;
    said = await tell("models");
    expect(said[1]).toEqual({ display: "system" });
    expect(said[0]).toBe(["GPT models on your ChatGPT plan",
      "gpt-6.2-sol  GPT-6.2-Sol  500k  low* medium high xhigh max  (gpt)", "gpt-6-luna  GPT-6-Luna  272k  low medium* high xhigh max", "Listed now."].join("\n"));
    expect(fake.requests("token").filter((r) => r.form.grant_type === "refresh_token").length).toBe(1);
    expect(fake.requests("models").length).toBe(1);
    expect(fake.requests("models")[0].headers.authorization).toBe(`Bearer ${fake.auth.tokens().access}`);
    expect(models.readModelCache(CLIENT).rows.map((r) => r.id)).toEqual(["gpt-6.2-sol", "gpt-6-luna"]);
    expect(Date.now() / 1000 - models.readModelCache(CLIENT).fetchedAt).toBeLessThan(30);
    expect(registry.listedEntries("openai").map((e) => e.id)).toEqual(["gpt-6.2-sol", "gpt-6-luna"]);   // this process sees the new list
  }, 30000);

  test("models: when the refresh fails, the cached list and why", async () => {
    seedOpenAI(configDir, { accessToken: "not-the-fakes-token", fetchedAt: s(Date.now()) - 600 });   // the fake answers 401 to it
    let said = null;
    said = (await tell("models"))[0];
    expect(said.split("\n")).toEqual(["GPT models on your ChatGPT plan",
      "gpt-6.2-sol  GPT-6.2-Sol  500k  low* medium high xhigh max  (gpt)", "gpt-6-luna  GPT-6-Luna  272k  low medium* high xhigh max",
      "Couldn't refresh the list (model list: HTTP 401); showing the one from 10 min ago."]);
    // an empty list does not replace the cached one
    fake.auth.tokens(); fake.setModels({ models: [] }); seedOpenAI(configDir, { accessToken: fake.auth.tokens().access, fetchedAt: s(Date.now()) - 600 });
    said = (await tell("models"))[0];
    expect(said.split("\n").at(-1)).toBe("Couldn't refresh the list (the list came back empty); showing the one from 10 min ago.");
    expect(models.readModelCache(CLIENT).rows.length).toBe(2);
  });

  test("a gpt target a refresh dropped is marked, with the way to re-pick it", async () => {
    // the texts: status and models name the kept target and say a restart picks again
    expect(cmd.statusText({ store: (seedOpenAI(configDir), auth.readStore()), now: FIXED_NOW, target: "gpt-6.2-sol", modelCache: { fetchedAt: s(FIXED_NOW) - 600, rows: ROWS.slice(1) } }).split("\n"))
      .toContain("gpt: gpt-6.2-sol (no longer on your plan's list; restart Meowcode to re-pick)");
    expect(cmd.modelsText({ rows: ROWS.slice(1), target: "gpt-6.2-sol", refreshed: true }).split("\n")).toEqual(["GPT models on your ChatGPT plan",
      "gpt-6-luna  GPT-6-Luna  272k  low medium* high xhigh max", "gpt: gpt-6.2-sol is no longer on your plan's list; restart Meowcode to re-pick.", "Listed now."]);
    // a listed target is not marked, whatever the case of the list's ids
    expect(cmd.modelsText({ rows: ROWS, target: "gpt-6.2-sol", refreshed: true })).not.toContain("re-pick");
    const upper = ROWS.map((row) => ({ ...row, id: row.id.toUpperCase() }));
    expect(cmd.modelsText({ rows: upper, target: "gpt-6.2-sol", refreshed: true })).not.toContain("re-pick");
    expect(cmd.modelsText({ rows: upper, target: "gpt-6.2-sol", refreshed: true })).toContain("GPT-6.2-SOL  GPT-6.2-Sol  500k  low* medium high xhigh max  (gpt)");
    const at = { store: auth.readStore(), now: FIXED_NOW, target: "gpt-6.2-sol" };
    expect(cmd.statusText({ ...at, modelCache: { fetchedAt: s(FIXED_NOW) - 600, rows: upper } }).split("\n")).toContain("gpt: gpt-6.2-sol");
    // an empty list says nothing about the target
    expect(cmd.statusText({ ...at, modelCache: { fetchedAt: s(FIXED_NOW) - 600, rows: [] } }).split("\n")).toContain("gpt: gpt-6.2-sol");
    // through the commands: the target is frozen (a settings read that works), then a refresh drops it
    cleanProviders(); seedOpenAI(configDir, { accessToken: fake.auth.tokens().access }); registry._resetRegistry();
    registry.setForeignSettingsReader(() => ({}));
    try {
      expect(registry.aliasTarget("gpt")).toBe("gpt-6.2-sol");
      fake.setModels({ models: MODELS_JSON.models.slice(1) });
      const listed = (await tell("models"))[0].split("\n");
      expect(listed).toContain("gpt: gpt-6.2-sol is no longer on your plan's list; restart Meowcode to re-pick.");
      expect(listed.at(-1)).toBe("Listed now.");
      expect((await tell("status"))[0].split("\n")).toContain("gpt: gpt-6.2-sol (no longer on your plan's list; restart Meowcode to re-pick)");
    } finally {
      registry.setForeignSettingsReader(() => settings.readSubagentSettings());
      fake.setModels(MODELS_JSON);
    }
  });

  test("models: no cached list and a failed refresh says so; signed out says to sign in", async () => {
    seedOpenAI(configDir, { accessToken: "not-the-fakes-token", rows: null });
    let said = null;
    said = (await tell("models"))[0];
    expect(said).toBe("GPT models on your ChatGPT plan\nCouldn't refresh the list (model list: HTTP 401); no list is saved yet.");
    cleanProviders(); seedOpenAI(configDir, { signedIn: false });
    said = (await tell("models"))[0];
    expect(said).toBe("Not signed in to ChatGPT. Run /openai login.");
    expect(fake.requests("models").length).toBe(1);   // the signed-out one asked nothing
  });

  test("logout: revokes, clears the tokens, keeps the registration, and ends GPT requests in flight", async () => {
    seedOpenAI(configDir);
    fake.script({ raw: [oaStream(oaText("a")), { sleep: 5000 }] });
    const f = fetchMod.createProviderFetch({ provider: "openai", model: "gpt-6.2-sol", cacheKey: "sess-1" }, { sleep: async () => {} });
    const res = await f(MSG_URL, post({ model: "gpt-6.2-sol", stream: true, messages: [user("hi")] }));
    const events = sseEvents(res);
    await Bun.sleep(50);
    let said = null;
    said = await tell("logout");
    expect(said).toEqual(["Signed out of ChatGPT. The sign-in was revoked at OpenAI.", { display: "system" }]);
    expect(fake.requests("revoke").map((r) => r.form.token)).toEqual(["rt-1"]);
    const record = auth.activeRecord(auth.readStore());
    expect([record.access_token, record.refresh_token, record.id_token]).toEqual([null, null, null]);
    expect(record.client_id).toBe(CLIENT);
    expect((await events).at(-1)).toEqual(seam.markedErrorBody("openai", { kind: "terminal", code: "signed_out", message: "Signed out of ChatGPT: run `/openai login`" }));
    said = (await tell("logout"))[0];
    expect(said).toBe("Not signed in to ChatGPT.");
    expect(fake.requests("revoke").length).toBe(1);
  });

  // Finding 3: with the lock held by another process (its <file>.lock, fresh), the sign-out fails after
  // upstream's lock retries (about 10 s) and stops no GPT request: the stream goes on to its end.
  test("logout: when another process holds the lock, nothing is stopped and the sign-out says it failed", async () => {
    seedOpenAI(configDir);
    fake.script({ raw: [oaStream(oaText("a")), { sleep: 12000 }, oaStream(oaText("b"))] });
    const f = fetchMod.createProviderFetch({ provider: "openai", model: "gpt-6.2-sol", cacheKey: "sess-1" }, { sleep: async () => {} });
    const res = await f(MSG_URL, post({ model: "gpt-6.2-sol", stream: true, messages: [user("hi")] }));
    const events = sseEvents(res);
    const lockDir = `${auth.tokenFile()}.lock`;
    fs.mkdirSync(lockDir);
    try {
      const el = await cmd.call(() => {}, {}, "logout");                        // the panel's work, told as the panel tells it
      const said = await new Promise((resolve) => cmd.runWork({ work: el.props.work, failure: el.props.failure, onDone: resolve }));
      expect(said).toBe("Couldn't sign out (Lock file is already being held).");
      expect(fetchMod.abortProviderRequests("openai", { kind: "terminal", code: "probe", message: "probe" })).toBe(1);   // the stream was still live
    } finally {
      fs.rmdirSync(lockDir);
    }
    const ended = await events;
    expect(ended.at(-1)).toEqual(seam.markedErrorBody("openai", { kind: "terminal", code: "probe", message: "probe" }));   // only the probe ended it, never "Signed out"
    expect(JSON.stringify(ended)).not.toContain("Signed out of ChatGPT");
    expect(fake.requests("revoke")).toEqual([]); expect(auth.isSignedIn(auth.readStore())).toBe(true);
  }, 30000);

  test("logout: a revocation that fails still clears the tokens, and says why", async () => {
    seedOpenAI(configDir);
    fake.auth.failNextRevoke(500);
    let said = null;
    said = (await tell("logout"))[0];
    expect(said).toBe("Signed out of ChatGPT. Revoking it at OpenAI didn't work (HTTP 500); the local tokens are cleared.");
    expect(auth.isSignedIn(auth.readStore())).toBe(false);
  });

  describe("the sign-in URL", () => {
    const logged = [];
    const log = (line) => { logged.push(String(line)); };
    beforeEach(() => { logged.length = 0; });

    test("shownUrl leaves out id_token_hint and nothing else", () => {
      const full = "https://auth.example/authorize?response_type=code&client_id=c1&id_token_hint=aaa.bbb.ccc&login_hint=a%40b.c&state=x";
      expect(cmd.shownUrl(full)).toBe("https://auth.example/authorize?response_type=code&client_id=c1&login_hint=a%40b.c&state=x");
      expect(cmd.shownUrl("https://auth.example/authorize?a=1&id_token_hint=zzz")).toBe("https://auth.example/authorize?a=1");
      expect(cmd.shownUrl("https://auth.example/authorize?a=1")).toBe("https://auth.example/authorize?a=1");
    });

    test("a re-sign-in: the browser gets the whole URL, the screen the one without the hint, the log neither", async () => {
      seedOpenAI(configDir);
      const opened = [];
      const login = await cmd.startLogin({ port: 0, log, openUrl: async (url) => { opened.push(url); return true; } });
      expect(login.url).toContain("id_token_hint=idt-1");
      expect(login.shown).not.toContain("id_token_hint");
      expect(login.shown).not.toContain("idt-1");
      expect(new URL(login.shown).searchParams.get("login_hint")).toBe("test@example.com");
      expect(await login.open()).toBe(true);
      expect(opened).toEqual([login.url]);
      await fake.browse(login.url);
      expect(await login.done).toMatchObject({ ok: true, email: "test@example.com" });
      expect(logged.length).toBeGreaterThan(0);   // the sign-in did log (the proof below is not about silence)
      const params = new URL(login.url).searchParams;
      for (const line of logged) {
        for (const secret of [login.url, login.shown, "id_token_hint", "idt-1", params.get("state"), params.get("nonce"), params.get("code_challenge"), login.url.split("?")[0]])
          expect(line, `a log line holds ${secret}`).not.toContain(secret);
      }
    });

    test("a browser that does not open is logged without the URL; a first sign-in has no hint to leave out", async () => {
      const login = await cmd.startLogin({ port: 0, log, openUrl: async () => { throw new Error("no browser"); } });
      expect(login.shown).toBe(login.url);
      expect(await login.open()).toBe(false);
      expect(logged).toContain("openai sign-in: the browser did not open");
      login.cancel();
      expect(await login.done).toEqual({ ok: false, reason: "The sign-in was cancelled." });
      for (const line of logged) expect(line).not.toContain(login.url.split("?")[0]);
    });

    test("--new starts without the saved account's hint", async () => {
      seedOpenAI(configDir);
      const login = await cmd.startLogin({ fresh: true, port: 0, log, openUrl: async () => true });
      expect(login.url).not.toContain("id_token_hint");
      login.cancel(); await login.done;
    });
  });
});

test("the module is ASCII, as the added modules are", () => {
  const text = fs.readFileSync(new URL("../customize/added/src/commands/openai-command.js", import.meta.url), "utf8");
  expect(/[^\x00-\x7f]/.test(text)).toBe(false);
  expect(text).toContain("\\u00b7");
});
