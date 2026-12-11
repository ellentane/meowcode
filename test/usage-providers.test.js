import "./support/gemini-env.js";
// The other providers' usage for /usage, the half that keeps and reads (meow-usage-providers.js):
// a ChatGPT reply's x-codex-* headers kept as the signed-in account's snapshot (in memory and in
// providers/openai-usage.json, written only when the numbers change), Gemini's quota read with a
// stand-in auth and transport that answer with the recorded quota summary, a failure as one line,
// and no section for a provider that is not signed in. Everything is under a temp config dir; no
// request leaves the process.
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  CACHE_MS, _resetUsage, geminiUsageSection, initialSections, openaiUsageSection, providerSections, readOpenAIUsage, recordOpenAIReply,
  signedInProviders, usageFile,
} from "../customize/added/src/meow-usage-providers.js";
import { OPENAI_NONE } from "../customize/added/src/meow-usage-limits.js";
import { LINK, fixture, seedGoogle } from "./support/gemini-env.js";
import { CLIENT, cleanProviders, configDir, seedOpenAI } from "./support/openai-env.js";

const QUOTA = fixture("quota-summary.json");
const NOW = Date.parse("2026-12-01T12:00:00Z");
const S = (iso) => Math.floor(Date.parse(iso) / 1000);
const HEADERS = new Headers({
  "x-codex-primary-used-percent": "12.5", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": String(S("2026-12-01T15:00:00Z")),
  "x-codex-secondary-used-percent": "41", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": String(S("2026-12-05T09:00:00Z")),
});

// A Code Assist transport that answers retrieveUserQuotaSummary with the recording, and logs each call.
function quotaTransport(reply = () => new Response(JSON.stringify(QUOTA.response.body))) {
  const calls = [];
  const transport = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return reply();
  };
  return { transport, calls };
}
const fakeAuth = (token = "gg-fake") => ({ calls: 0, async token() { this.calls += 1; if (token instanceof Error) throw token; return token; } });

beforeEach(() => { cleanProviders(); _resetUsage(); });
afterEach(() => { cleanProviders(); _resetUsage(); });

test("nobody signed in: no provider, no section, and a reply's headers keep nothing", async () => {
  expect(signedInProviders()).toEqual([]);
  expect(initialSections()).toEqual([]);
  expect(await providerSections()).toEqual([]);
  expect(recordOpenAIReply({ status: 200, headers: HEADERS })).toBeNull();
  expect(fs.existsSync(usageFile())).toBe(false);
});

test("ChatGPT: a reply's windows become the account's snapshot, saved once per change", () => {
  seedOpenAI(configDir);
  expect(signedInProviders()).toEqual(["openai"]);
  // signed in, nothing replied yet
  expect(openaiUsageSection({ now: () => NOW })).toMatchObject({ provider: "openai", bars: [], notes: [OPENAI_NONE] });

  const snap = recordOpenAIReply({ status: 200, headers: HEADERS }, { now: () => NOW });
  expect(snap).toEqual({ clientId: CLIENT, at: NOW,
    primary: { usedPercent: 12.5, windowMinutes: 300, resetsAt: S("2026-12-01T15:00:00Z") },
    secondary: { usedPercent: 41, windowMinutes: 10080, resetsAt: S("2026-12-05T09:00:00Z") } });
  const saved = JSON.parse(fs.readFileSync(usageFile(), "utf8"));
  expect(saved).toEqual({ version: 1, snapshot: snap });
  expect((fs.statSync(usageFile()).mode & 0o777).toString(8)).toBe("600");

  // the same numbers again: kept in memory with the new time, the file is not written
  fs.writeFileSync(usageFile(), JSON.stringify({ version: 1, snapshot: { ...snap, at: 1 } }));
  recordOpenAIReply({ headers: HEADERS }, { now: () => NOW + 60e3 });
  expect(JSON.parse(fs.readFileSync(usageFile(), "utf8")).snapshot.at).toBe(1);
  const section = openaiUsageSection({ now: () => NOW + 120e3 });
  expect(section.bars.map((b) => [b.title, b.utilization])).toEqual([["Current session", 12.5], ["Current week", 41]]);
  expect(section.notes).toEqual(["As of the last GPT reply, 1 min ago"]);

  // changed numbers: written
  const more = new Headers(HEADERS);
  more.set("x-codex-primary-used-percent", "30");
  recordOpenAIReply({ headers: more }, { now: () => NOW + 180e3 });
  expect(JSON.parse(fs.readFileSync(usageFile(), "utf8")).snapshot.primary.usedPercent).toBe(30);

  // a reply without the headers keeps the snapshot as it is
  expect(recordOpenAIReply({ headers: new Headers({ "content-type": "text/event-stream" }) })).toBeNull();
  expect(readOpenAIUsage(CLIENT).primary.usedPercent).toBe(30);
});

test("ChatGPT: a new process reads the saved snapshot; another account's is not shown", () => {
  seedOpenAI(configDir);
  recordOpenAIReply({ headers: HEADERS }, { now: () => NOW });
  _resetUsage(); // a new process
  expect(openaiUsageSection({ now: () => NOW + 2 * 3600e3 })).toMatchObject({
    bars: [{ title: "Current session", utilization: 12.5 }, { title: "Current week", utilization: 41 }],
    notes: ["As of the last GPT reply, 2 h ago"],
  });
  // signed in as another registration: the snapshot is not its own
  _resetUsage();
  seedOpenAI(configDir, { clientId: "oaiapp_other" });
  expect(readOpenAIUsage("oaiapp_other")).toBeNull();
  expect(openaiUsageSection({ now: () => NOW }).notes).toEqual([OPENAI_NONE]);
  // a junk file reads as nothing
  fs.writeFileSync(usageFile(), "not json");
  expect(readOpenAIUsage(CLIENT)).toBeNull();
});

test("ChatGPT: the plan comes from the stored ID token's claim", () => {
  seedOpenAI(configDir);
  const file = path.join(configDir, "providers", "openai.json");
  const store = JSON.parse(fs.readFileSync(file, "utf8"));
  const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } })).toString("base64url");
  store.accounts[CLIENT].id_token = `e30.${claims}.sig`;
  fs.writeFileSync(file, JSON.stringify(store));
  expect(openaiUsageSection({ now: () => NOW }).plan).toBe("Pro");
});

test("Gemini: one quota call with the link's project and the agy identity, and the recorded buckets", async () => {
  seedGoogle(configDir);
  expect(signedInProviders()).toEqual(["google"]);
  expect(initialSections()).toEqual([{ provider: "google", title: "Gemini", plan: "Google AI Pro", bars: [], notes: [], error: null, loading: true }]);
  const { transport, calls } = quotaTransport();
  const auth = fakeAuth();
  const section = await geminiUsageSection({ now: () => NOW, auth, transport });
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toEndWith("/v1internal:retrieveUserQuotaSummary");
  expect(calls[0].body).toEqual({ project: LINK.project });
  expect(calls[0].headers.authorization).toBe("Bearer gg-fake");
  expect(calls[0].headers["user-agent"]).toStartWith("antigravity/");
  expect(section).toMatchObject({ provider: "google", plan: "Google AI Pro", error: null });
  expect(section.bars.map((b) => [b.title, Math.floor(b.utilization), b.resetsAt])).toEqual([
    ["Current session", 7, "2026-12-01T15:11:16.000Z"], ["Current week", 1, "2026-12-08T10:11:16.000Z"]]);
  // opened again within CACHE_MS: no second call; after it, one more
  await geminiUsageSection({ now: () => NOW + 1000, auth, transport });
  expect(calls).toHaveLength(1);
  await geminiUsageSection({ now: () => NOW + CACHE_MS + 1, auth, transport });
  expect(calls).toHaveLength(2);
});

test("Gemini: a failure is one line with the reason, never a throw", async () => {
  seedGoogle(configDir);
  const denied = quotaTransport(() => new Response('{"error":{"status":"PERMISSION_DENIED"}}', { status: 403 }));
  expect(await geminiUsageSection({ now: () => NOW, auth: fakeAuth(), transport: denied.transport }))
    .toMatchObject({ provider: "google", plan: "Google AI Pro", bars: [], error: "Couldn't read the Gemini usage (HTTP 403)." });
  const broke = quotaTransport(() => { throw new TypeError("fetch failed"); });
  expect((await geminiUsageSection({ now: () => NOW, auth: fakeAuth(), transport: broke.transport })).error).toBe("Couldn't read the Gemini usage (fetch failed).");
  const none = quotaTransport();
  expect((await geminiUsageSection({ now: () => NOW, auth: fakeAuth(new Error("agy's login is missing from the keyring.")), transport: none.transport })).error)
    .toBe("Couldn't read the Gemini usage (agy's login is missing from the keyring).");
  expect(none.calls).toHaveLength(0);
  // a link without a project asks for nothing
  seedGoogle(configDir, { rows: null });
  fs.writeFileSync(path.join(configDir, "providers", "google.json"), JSON.stringify({ ...LINK, project: "" }));
  expect((await geminiUsageSection({ now: () => NOW, auth: fakeAuth(), transport: none.transport })).error).toMatch(/no project/);
  expect(none.calls).toHaveLength(0);
});

test("both signed in: ChatGPT's section first, then Gemini's", async () => {
  seedOpenAI(configDir);
  seedGoogle(configDir);
  recordOpenAIReply({ headers: HEADERS }, { now: () => NOW });
  const { transport } = quotaTransport();
  const sections = await providerSections({ now: () => NOW, auth: fakeAuth(), transport });
  expect(sections.map((s) => [s.provider, s.bars.length, s.error])).toEqual([["openai", 2, null], ["google", 2, null]]);
  expect(initialSections({ now: () => NOW }).map((s) => [s.provider, s.loading])).toEqual([["openai", false], ["google", true]]);
});
