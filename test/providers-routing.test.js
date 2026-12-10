// Patch 75 (provider routing) on the files a build produced: upstream's client factory returns a
// stock SDK client whose fetch is the provider fetch for any registry id, before any Claude auth
// runs. The isolation test is the seam's main guarantee: with every Anthropic credential the
// environment can carry set to a marker, upstream's own factory builds a client whose request
// reaches the fake provider with none of them, no Anthropic header and no Anthropic identifier,
// and nothing reaches the Anthropic face.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped only where there
// is no tree at all.
import "./support/provider-env.js";
import { configDir } from "./support/provider-env.js";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { openTree } from "../tools/fork/lib/patch.js";
import patch, { factoryOf } from "../customize/patches/75-provider-routing.js";
import { MSG_URL, controlHeaderNames, finish, post, startFakeProvider, text, user } from "./support/fake-provider.js";
import { removeTrees, roundTrip, treeFrom } from "./support/patch-tree.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";
import { link } from "./upstream-link.js";
import { SALT_FILE, deriveCacheKey } from "../customize/added/src/meow-provider-cache-key.js";

const SRC = path.resolve(process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname);
const present = fs.existsSync(`${SRC}/meowcode-engine.js`);
const suite = present ? describe : describe.skip;

// Before any module of the tree loads: the fake on, and every Anthropic credential set to a marker.
const fake = await startFakeProvider();
// A profile the SDK's default-credential lookup would really load: owner-only modes (it refuses a
// group- or world-readable credentials file) and a token that is still valid (an expired one
// would fail its refresh and end the request, catching a leak by accident, not by assertion).
const anthropicConfig = path.join(configDir, "anthropic-config");
const ownerOnly = (dir, name, value) => {
  fs.mkdirSync(path.join(anthropicConfig, dir), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(anthropicConfig, dir), 0o700);
  fs.writeFileSync(path.join(anthropicConfig, dir, name), JSON.stringify(value), { mode: 0o600 });
  fs.chmodSync(path.join(anthropicConfig, dir, name), 0o600);
};
fs.mkdirSync(anthropicConfig, { recursive: true, mode: 0o700 });
fs.chmodSync(anthropicConfig, 0o700);
ownerOnly("configs", "default.json", { version: "1.0", authentication: { type: "user_oauth", client_id: "seam" } });
ownerOnly("credentials", "default.json", { access_token: "SEAMPROFILE", refresh_token: "SEAMREFRESH", expires_at: Math.floor(Date.now() / 1000) + 3600 });
const MARKED = ["MEOWCODE_FAKE_PROVIDER", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_CONFIG_DIR"];
const saved = Object.fromEntries(MARKED.map((key) => [key, process.env[key]]));
Object.assign(process.env, {
  MEOWCODE_FAKE_PROVIDER: fake.fakeUrl,
  ANTHROPIC_BASE_URL: fake.anthropicUrl,
  ANTHROPIC_API_KEY: "sk-ant-SEAMKEY",
  ANTHROPIC_AUTH_TOKEN: "SEAMTOKEN",
  ANTHROPIC_CUSTOM_HEADERS: "X-Seam-Custom: SEAMCUSTOM",
  ANTHROPIC_CONFIG_DIR: anthropicConfig,
});

// every file holding getModelProvider(, and the engine
const ROUTING_FILES = ["meowcode-engine.js", "services/api/cloud/cloud-provider-cache.js", "services/api/model-catalog/baked-model-catalog.js",
  "sessions/computer-use-session.js", "chunk-dds7xhsh.js", "app/meowcode.js", "agent/remote/turn-stream-transcript.js",
  "agent/models/permission-effort-config.js", "sessions/identity.js", "agent/messaging/queued-prompt-host-hooks.js",
  "ui/components/mark-configured-models-text-trusted.js"];

// A Response's SSE events as they arrive, pings left out: the SDK's stream iterator, standing in.
async function* nonPingEvents(res) {
  const decoder = new TextDecoder();
  let buffer = "";
  const parse = (chunk) => {
    const data = chunk.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart());
    return data.length ? JSON.parse(data.join("\n")) : null;
  };
  for await (const bytes of res.body) {
    buffer += decoder.decode(bytes, { stream: true });
    const chunks = buffer.split(/\r?\n\r?\n/);
    buffer = chunks.pop();
    for (const chunk of chunks) {
      const event = parse(chunk);
      if (event && event.type !== "ping") yield event;
    }
  }
  const last = buffer.trim() ? parse(buffer) : null;
  if (last && last.type !== "ping") yield last;
}

const factory = async () => {
  const { name, file } = await factoryOf(openTree(SRC));
  return (await import(path.join(SRC, file)))[name];
};

let home;
beforeAll(async () => {
  home = freshHome();
  if (!present) return;
  // `bun test test/` runs every file in one process: an earlier file may have loaded the tree's
  // modules before the fake was on, so its registry was built without the fake's ids and
  // meow-provider-client.js registered nothing. Rebuild the one and register the other, as a
  // process started with MEOWCODE_FAKE_PROVIDER set does on import.
  (await import(path.join(SRC, "meow-models.js")))._resetRegistry();
  const { registerProvider, _resetProviderState } = await import(path.join(SRC, "meow-provider-fetch.js"));
  const { fakeAuth, fakeTranslator } = await import(path.join(SRC, "meow-fake-wire.js"));
  _resetProviderState();
  registerProvider("fake", { translator: fakeTranslator, auth: fakeAuth });
});
beforeEach(() => fake.reset());
afterAll(async () => {
  removeTrees();
  home?.cleanup();
  await fake.close();
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});

suite("patch 75: provider routing", () => {
  // three parses of the 12 MB engine: past the 5 s default under the verify stage's parallel
  // workers; its time limit guards against a hang, not against slowness
  test("provider routing round-trips on the built tree", () => roundTrip(patch, { src: SRC, files: ROUTING_FILES, patchId: "provider-routing" }), 60000);

  test("the assert counts getModelProvider( call sites", async () => {
    const t = treeFrom(SRC, ROUTING_FILES);
    await patch.assert(t);
    t.write("extra.js", "getModelProvider(x);\n");
    await expect(patch.assert(t)).rejects.toThrow(/occurs 66 times, not 65/);
  });

  test("the assert counts a call through a parameter of the lookup's name apart", async () => {
    const t = treeFrom(SRC, ROUTING_FILES);
    t.write("extra.js", "function pick(id, getModelProvider) {\n  return getModelProvider(id);\n}\n");
    await expect(patch.assert(t)).rejects.toThrow(/through a parameter of that name 2 times, not 1 \(.*extra\.js:pick/);
    t.write("extra.js", "const pick = (id, getModelProvider = String) => {\n  if (id) getModelProvider(id);\n};\n");
    await expect(patch.assert(t)).rejects.toThrow(/through a parameter of that name 2 times, not 1/);
    t.write("extra.js", "function pick(id, provider) {\n  return getModelProvider(id);\n}\n");
    await expect(patch.assert(t)).rejects.toThrow(/occurs 66 times, not 65/);
  });

  test("the assert requires the dynamic model-config fetch to stay off", async () => {
    const t = treeFrom(SRC, ROUTING_FILES);
    t.write("meowcode-engine.js", t.read("meowcode-engine.js").replace(/(function isDynamicModelConfigFetchEnabled\(\) \{\s*return )false;/, "$1true;"));
    await expect(patch.assert(t)).rejects.toThrow(/guard waitForModelConfigFetch/);
  });

  test("the assert requires every content block type upstream knows to be in the seam's table", async () => {
    const t = treeFrom(SRC, ROUTING_FILES);
    t.write("meowcode-engine.js", t.read("meowcode-engine.js").replace("KNOWN_CONTENT_BLOCK_TYPES = [", 'KNOWN_CONTENT_BLOCK_TYPES = ["meow_new_block", '));
    await expect(patch.assert(t)).rejects.toThrow(/meow_new_block/);
  });

  test("the branch precedes every Claude auth step", async () => {
    const { file, name } = await factoryOf(openTree(SRC)), text = fs.readFileSync(path.join(SRC, file), "utf8");
    const body = text.slice(text.indexOf(`function ${name}(`)), at = body.indexOf("// meowcode: provider-routing client");
    expect(at).toBeGreaterThan(0);
    for (const call of ["refreshOAuthTokensWithResult(", "applyAuthTokenHeader(", "createApiFetch("]) expect(at).toBeLessThan(body.indexOf(call));
  });

  test("seam isolation: upstream's own client reaches the fake with no Anthropic credentials", async () => {
    const session = "5d0c2a5e-8f1b-4c3d-9e7a-6b5c4d3e2f1a";
    const client = await (await factory())({ model: "fake-sol", maxRetries: 0, source: "repl_main_thread", agentContext: { agentType: "main", agentId: session } });
    const { data } = await client.beta.messages.create({ model: "fake-sol", max_tokens: 100, stream: true, metadata: { user_id: "u" },
      system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.330; cch=00000" }, { type: "text", text: "You are" }],
      messages: [{ role: "user", content: "hi" }] }).withResponse();
    let reply = "";
    for await (const e of data) if (e.type === "content_block_delta") reply += e.delta.text;
    expect(reply).toBe("ok");
    // The client itself holds no credential, checked once the request has finished (the SDK's
    // default-credential lookup is async): without __auth it would have loaded the profile above
    // (provider and tokenCache set) or recorded why not (error); without apiKey or authToken
    // null it would have read ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN.
    const { PLACEHOLDER_BASE_URL } = await import(path.join(SRC, "meow-provider-client.js"));
    expect({ ...client._authState }).toEqual({ provider: null, tokenCache: null, resolution: null, error: null, extraHeaders: {} });
    expect([client.apiKey, client.authToken, client.baseURL]).toEqual([null, null, PLACEHOLDER_BASE_URL]);
    const got = fake.requests("fake")[0];
    expect(Object.keys(got.headers).sort()).toEqual(await controlHeaderNames(fake));
    // ruling 26: the provider's key is the salted hash of the session id, never the id itself
    const salt = fs.readFileSync(path.join(configDir, "providers", SALT_FILE), "utf8").trim();
    expect(got.headers["session-id"]).toBe(deriveCacheKey(salt, session));
    expect(JSON.stringify(fake.requests("fake"))).not.toContain(session);
    expect(JSON.stringify(fake.requests("fake")) + JSON.stringify(fake.requests("anthropic"))).not.toMatch(/SEAMKEY|SEAMTOKEN|SEAMCUSTOM|SEAMPROFILE|SEAMREFRESH|x-anthropic-billing-header|"u"/);
    expect(got.body.inbound.unknown).toEqual([]);
    expect(fake.requests("anthropic").length).toBe(0);
  });

  test("fake-sol[1m] routes to the provider", async () => { // Review Focus 2
    const client = await (await factory())({ model: "fake-sol[1m]", maxRetries: 0, source: "repl_main_thread", agentContext: { agentType: "main", agentId: "s-1" } });
    await client.beta.messages.create({ model: "fake-sol[1m]", max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    expect(fake.requests("fake").at(-1).body.model).toBe("fake-sol");
    expect(fake.requests("anthropic").length).toBe(0);
  });

  test("an id typed in another case routes to the provider", async () => { // Review Focus 2
    const client = await (await factory())({ model: "Fake-Sol", maxRetries: 0, source: "repl_main_thread", agentContext: { agentType: "main", agentId: "s-1" } });
    await client.beta.messages.create({ model: "Fake-Sol", max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    expect(fake.requests("fake").at(-1).body.model).toBe("fake-sol");
    expect(fake.requests("anthropic").length).toBe(0);
  });

  test("upstream's heartbeat turns the fetch's chunk times into pings", async () => {
    const eng = await link(SRC, "meowcode-engine.js", {});
    const { createProviderFetch } = await import(path.join(SRC, "meow-provider-fetch.js"));
    const f = createProviderFetch({ provider: "fake", model: "fake-sol", cacheKey: "h" }, { timeScale: 0.005 });
    fake.script("fake", { events: [...text("a"), { sleep: 650 }, ...text("b"), finish({ kind: "end_turn" })] });
    const res = await f(MSG_URL, post({ model: "fake-sol", stream: true, messages: [user("hi")] }));
    const out = [];
    const clock = { monotonicNow: () => performance.now(), setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); } };
    for await (const e of eng.get("addHeartbeatPings")(nonPingEvents(res), res._chunkTimes, 30, clock)) out.push(e);
    const a = out.findIndex((e) => e.delta?.text === "a"), b = out.findIndex((e) => e.delta?.text === "b");
    expect(a).toBeGreaterThanOrEqual(0);
    expect(out.slice(a, b).filter((e) => e.type === "ping").length).toBeGreaterThanOrEqual(3);
  });

  test.skipIf(!BIN)("binary smoke: -p with --model fake-sol prints the fake's reply", async () => {
    fake.script("fake", { events: [...text("FAKE_SMOKE_OK"), finish({ kind: "end_turn" })] });
    const r = await runMeowcode({ args: ["-p", "say hi", "--model", "fake-sol"], env: { MEOWCODE_FAKE_PROVIDER: fake.fakeUrl, ANTHROPIC_BASE_URL: fake.anthropicUrl, ANTHROPIC_API_KEY: "sk-ant-SEAMKEY" }, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "FAKE_SMOKE_OK" });
    expect(fake.requests("anthropic").every((q) => q.body.model !== "fake-sol")).toBe(true);
  }, 60000);
});
