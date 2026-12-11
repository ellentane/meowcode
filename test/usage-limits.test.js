import "./support/provider-env.js";
// The other providers' usage for /usage, the pure half (meow-usage-limits.js): the x-codex-*
// headers read as the Codex CLI reads them, the plan claim of an ID token, Google's recorded quota
// summary turned into bars, and the sections /usage draws. No I/O, no clock: every time is given.
import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { retrieveQuotaSummary } from "../customize/added/src/meow-gemini-api.js";
import {
  OPENAI_NONE, ageText, cleanSnapshot, codexLimitsFromHeaders, failedSection, geminiSection, loadingSection, openaiSection,
  planName, planOfIdToken, sameLimits, sectionHeading, usedLabel, windowTitle,
} from "../customize/added/src/meow-usage-limits.js";

const QUOTA = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures", "providers", "gemini", "quota-summary.json"), "utf8"));
const NOW = Date.parse("2026-12-01T12:00:00Z");
const S = (iso) => Math.floor(Date.parse(iso) / 1000);

// What a ChatGPT-plan reply carries, in the names and units of codex-rs/codex-api/src/rate_limits.rs.
const HEADERS = {
  "x-codex-primary-used-percent": "12.5", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": String(S("2026-12-01T15:00:00Z")),
  "x-codex-secondary-used-percent": "41", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": String(S("2026-12-05T09:00:00Z")),
  "content-type": "text/event-stream",
};

test("the headers: both windows, from a fetch Headers or a plain object, names in any case", () => {
  const want = {
    primary: { usedPercent: 12.5, windowMinutes: 300, resetsAt: S("2026-12-01T15:00:00Z") },
    secondary: { usedPercent: 41, windowMinutes: 10080, resetsAt: S("2026-12-05T09:00:00Z") },
  };
  expect(codexLimitsFromHeaders(new Headers(HEADERS))).toEqual(want);
  expect(codexLimitsFromHeaders(HEADERS)).toEqual(want);
  const upper = Object.fromEntries(Object.entries(HEADERS).map(([k, v]) => [k.toUpperCase(), v]));
  expect(codexLimitsFromHeaders(upper)).toEqual(want);
});

test("the headers: Codex's own rules for a window", () => {
  // Codex's test values: one window of an hour
  expect(codexLimitsFromHeaders({ "x-codex-primary-used-percent": "12.5", "x-codex-primary-window-minutes": "60", "x-codex-primary-reset-at": "1704069000" }))
    .toEqual({ primary: { usedPercent: 12.5, windowMinutes: 60, resetsAt: 1704069000 }, secondary: null });
  // no used percent: no window; a window that says nothing (0 %, no length, no reset): none
  expect(codexLimitsFromHeaders({ "x-codex-primary-window-minutes": "300" })).toBeNull();
  expect(codexLimitsFromHeaders({ "x-codex-primary-used-percent": "0" })).toBeNull();
  expect(codexLimitsFromHeaders({ "x-codex-primary-used-percent": "0", "x-codex-primary-window-minutes": "300" })?.primary).toEqual({ usedPercent: 0, windowMinutes: 300, resetsAt: null });
  // junk numbers are not numbers; an integer field is an integer
  expect(codexLimitsFromHeaders({ "x-codex-primary-used-percent": "lots" })).toBeNull();
  expect(codexLimitsFromHeaders({ "x-codex-primary-used-percent": "5", "x-codex-primary-reset-at": "17.5" })?.primary.resetsAt).toBeNull();
  // nothing of Codex's at all: a reply without rate limits
  expect(codexLimitsFromHeaders({ "content-type": "application/json" })).toBeNull();
  expect(codexLimitsFromHeaders(null)).toBeNull();
  expect(codexLimitsFromHeaders(new Headers())).toBeNull();
});

test("a snapshot is kept clean, and compares by its numbers", () => {
  const limits = codexLimitsFromHeaders(HEADERS);
  const snap = cleanSnapshot({ clientId: "oaiapp_x", at: NOW, ...limits, extra: "dropped" });
  expect(snap).toEqual({ clientId: "oaiapp_x", at: NOW, ...limits });
  expect(cleanSnapshot({ clientId: "", at: NOW, ...limits })).toBeNull();
  expect(cleanSnapshot({ clientId: "a", at: NOW, primary: { usedPercent: "1" }, secondary: null })).toBeNull();
  expect(cleanSnapshot("x")).toBeNull();
  expect(sameLimits(snap, { ...snap, at: NOW + 5000 })).toBe(true);
  expect(sameLimits(snap, { ...snap, primary: { ...snap.primary, usedPercent: 13 } })).toBe(false);
  expect(sameLimits(null, snap)).toBe(false);
});

const jwt = (payload) => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

test("the plan: the ID token's chatgpt_plan_type, by ChatGPT's names", () => {
  expect(planOfIdToken(jwt({ "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } }))).toBe("Plus");
  expect(planOfIdToken(jwt({ "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } }))).toBe("Pro");
  expect(planOfIdToken(jwt({ "https://api.openai.com/auth": { chatgpt_plan_type: "self_serve_business" } }))).toBe("Self Serve Business");
  // no claim, an opaque namespace, junk: unknown
  expect(planOfIdToken(jwt({ "https://api.openai.com/auth": { per_user_salt: "x" } }))).toBeNull();
  expect(planOfIdToken(jwt({ email: "a@example.com" }))).toBeNull();
  expect(planOfIdToken("idt-1")).toBeNull();
  expect(planOfIdToken(null)).toBeNull();
  expect(planOfIdToken("a.!!!.c")).toBeNull();
  expect([planName("guest"), planName("unknown"), planName("<b>"), planName("go"), planName("prolite")]).toEqual([null, null, null, "Go", "Pro Lite"]);
});

test("window names: upstream's for the session and the week, else the length", () => {
  expect([windowTitle(300), windowTitle(10080), windowTitle(60), windowTitle(1440 * 30), windowTitle(90), windowTitle(null)])
    .toEqual(["Current session", "Current week", "1-hour limit", "30-day limit", "90-minute limit", "Usage limit"]);
  expect([ageText(5000), ageText(5 * 60e3), ageText(3 * 3600e3), ageText(2 * 86400e3)]).toEqual(["just now", "5 min ago", "3 h ago", "2 d ago"]);
  expect([usedLabel(12.5), usedLabel(99.9), usedLabel(140), usedLabel(-3)]).toEqual(["12% used", "99% used", "100% used", "0% used"]);
});

test("ChatGPT's section: a bar per window, its age, and a window that has reset since", () => {
  const snap = cleanSnapshot({ clientId: "c", at: NOW - 4 * 60e3, ...codexLimitsFromHeaders(HEADERS) });
  expect(openaiSection({ snapshot: snap, plan: "Plus", now: NOW })).toEqual({
    provider: "openai", title: "ChatGPT", plan: "Plus", error: null, loading: false,
    bars: [
      { title: "Current session", utilization: 12.5, resetsAt: "2026-12-01T15:00:00.000Z", weekly: false, reset: false },
      { title: "Current week", utilization: 41, resetsAt: "2026-12-05T09:00:00.000Z", weekly: true, reset: false },
    ],
    notes: ["As of the last GPT reply, 4 min ago"],
  });
  // the session window reset at 15:00; at 16:00 it shows 0 % and says so
  const later = openaiSection({ snapshot: snap, plan: null, now: Date.parse("2026-12-01T16:00:00Z") });
  expect(later.bars[0]).toEqual({ title: "Current session", utilization: 0, resetsAt: "2026-12-01T15:00:00.000Z", weekly: false, reset: true });
  expect(later.bars[1].reset).toBe(false);
  // nothing recorded yet: one line that says how the numbers come
  expect(openaiSection({ snapshot: null, plan: "Pro", now: NOW })).toMatchObject({ bars: [], notes: [OPENAI_NONE], plan: "Pro" });
});

test("Gemini's section from the recorded quota summary: the session first, then the week", async () => {
  const buckets = await retrieveQuotaSummary("t", "p", { transport: async () => new Response(JSON.stringify(QUOTA.response.body)) });
  const section = geminiSection({ buckets, tier: "Google AI Pro", now: NOW });
  expect(section).toEqual({
    provider: "google", title: "Gemini", plan: "Google AI Pro", error: null, loading: false, notes: [],
    bars: [
      { title: "Current session", utilization: expect.closeTo(7.50279, 4), resetsAt: "2026-12-01T15:11:16.000Z", weekly: false, reset: false },
      { title: "Current week", utilization: expect.closeTo(1.87569, 4), resetsAt: "2026-12-08T10:11:16.000Z", weekly: true, reset: false },
    ],
  });
  expect(section.bars.map((b) => usedLabel(b.utilization))).toEqual(["7% used", "1% used"]);
  // two groups with Gemini buckets: each bar names its group
  const two = geminiSection({ buckets: [...buckets, { group: "Other", window: "5h", remaining: 0.5, resetTime: null }], tier: null, now: NOW });
  expect(two.bars.map((b) => b.title)).toEqual(["Current session (Gemini Models)", "Current session (Other)", "Current week (Gemini Models)"]);
  expect(two.bars[1]).toMatchObject({ utilization: 50, resetsAt: null });
  // no buckets: a line that says so
  expect(geminiSection({ buckets: [], tier: "Antigravity", now: NOW })).toMatchObject({ bars: [], notes: ["Google listed no Gemini quota for this account."] });
});

test("a failed read is one line; the heading names the plan", () => {
  expect(failedSection("google", "HTTP 403")).toEqual({ provider: "google", title: "Gemini", plan: null, bars: [], notes: [], error: "Couldn't read the Gemini usage (HTTP 403).", loading: false });
  expect(failedSection("openai", "no\ntoken.").error).toBe("Couldn't read the ChatGPT usage (no token).");
  expect(loadingSection("google", "Google AI Pro")).toMatchObject({ loading: true, plan: "Google AI Pro" });
  expect(sectionHeading({ title: "ChatGPT", plan: "Plus" })).toEqual({ title: "ChatGPT", plan: "Plus plan" });
  expect(sectionHeading({ title: "Gemini", plan: "Google AI Pro" })).toEqual({ title: "Gemini", plan: "Google AI Pro plan" });
  expect(sectionHeading({ title: "Gemini", plan: null })).toEqual({ title: "Gemini", plan: null });
});
