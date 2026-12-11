// The other providers' plan usage for /usage (patch 90): what is kept between replies, and what is
// read when /usage opens. The shapes and the sections are meow-usage-limits.js's.
//
//   ChatGPT  nothing is asked for. Every Responses reply OpenAI sends (2xx or not) passes its
//            headers to recordOpenAIReply (the provider fetch's `observe`, registered in
//            meow-provider-client.js); a reply with the x-codex-* windows becomes the account's
//            snapshot, kept in memory and in <config dir>/providers/openai-usage.json, so a new
//            session shows the last numbers with their age. The file is written only when the
//            numbers change. The plan comes from the stored ID token.
//   Gemini   one retrieveUserQuotaSummary call per open of /usage (none within CACHE_MS of the
//            last), with the token and the agy identity every Gemini request already uses
//            (meow-gemini-api.js). Nothing is called on a turn.
//
// A provider that is not signed in has no section. Nothing here throws: a failure becomes the
// provider's one-line section.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { retrieveQuotaSummary } from "./meow-gemini-api.js";
import { geminiAuth, readLink } from "./meow-gemini-auth.js";
import { activeRecord, isSignedIn, readStore } from "./meow-openai-auth.js";
import { providersDir } from "./meow-provider-errors.js";
import {
  cleanSnapshot, codexLimitsFromHeaders, failedSection, geminiSection, loadingSection, openaiSection, planOfIdToken, sameLimits,
} from "./meow-usage-limits.js";

const FILE_NAME = "openai-usage.json";
const FILE_VERSION = 1;
export const usageFile = () => path.join(providersDir(), FILE_NAME);
export const QUOTA_WAIT_MS = 15000;
export const CACHE_MS = 30000;

const reasonOf = (e) => (Number.isInteger(e?.status) ? `HTTP ${e.status}` : String(e?.message ?? e).replace(/\s+/g, " ").slice(0, 160));

// ---- ChatGPT: the snapshot ------------------------------------------------------------------------

let latest = null; // the newest snapshot this process took or read

// The kept snapshot of `clientId`, or null: missing, unreadable, another version or another account.
export function readOpenAIUsage(clientId, file = usageFile()) {
  if (latest && latest.clientId === clientId) return latest;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw?.version !== FILE_VERSION) return null;
    const snap = cleanSnapshot(raw.snapshot);
    return snap && snap.clientId === clientId ? snap : null;
  } catch {
    return null;
  }
}

// Owner-only and atomic, as the model cache is written: a temp file beside it, then a rename.
function writeOpenAIUsage(snapshot, file) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ version: FILE_VERSION, snapshot }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

// A reply's headers in: its windows kept as the signed-in account's snapshot. Returns the snapshot
// taken, or null when the reply carried none (or nobody is signed in). `deps` are a test's.
export function recordOpenAIReply({ headers } = {}, { now = Date.now, store = readStore, file = usageFile(), log = () => {} } = {}) {
  try {
    const limits = codexLimitsFromHeaders(headers);
    if (!limits) return null;
    const s = store();
    const clientId = isSignedIn(s) ? s.active_client_id : null;
    if (!clientId) return null;
    const snapshot = cleanSnapshot({ clientId, at: now(), ...limits });
    if (!snapshot) return null;
    const before = latest && latest.clientId === clientId ? latest : readOpenAIUsage(clientId, file);
    latest = snapshot;
    if (!sameLimits(before, snapshot)) {
      try { writeOpenAIUsage(snapshot, file); } catch (e) { log(`[meow-provider] openai: the usage snapshot was not saved (${reasonOf(e)})`); }
    }
    return snapshot;
  } catch {
    return null;
  }
}

// ---- who is signed in ---------------------------------------------------------------------------

// The providers /usage has a section for, in the order it draws them.
export function signedInProviders({ store = readStore, link = readLink } = {}) {
  const out = [];
  try { if (isSignedIn(store())) out.push("openai"); } catch {}
  try { if (link() !== null) out.push("google"); } catch {}
  return out;
}

// ---- the sections ----------------------------------------------------------------------------------

export function openaiUsageSection({ now = Date.now, store = readStore, file = usageFile() } = {}) {
  try {
    const s = store();
    if (!isSignedIn(s)) return null;
    const record = activeRecord(s);
    return openaiSection({ snapshot: readOpenAIUsage(s.active_client_id, file), plan: planOfIdToken(record?.id_token), now: now() });
  } catch (e) {
    return failedSection("openai", reasonOf(e));
  }
}

let geminiCache = null; // { at, key, section }

// Gemini's section, read now: null when not linked, else the quota or the failure's one line.
// `auth` and `transport` are a test's stand-ins.
export async function geminiUsageSection({ now = Date.now, link = readLink, auth = geminiAuth, transport } = {}) {
  let record = null;
  try { record = link(); } catch {}
  if (!record) return null;
  const tier = typeof record.tier === "string" && record.tier ? record.tier : null;
  const key = `${record.email ?? ""}\n${record.project ?? ""}`;
  if (geminiCache && geminiCache.key === key && now() - geminiCache.at < CACHE_MS) return geminiCache.section;
  let section;
  try {
    if (typeof record.project !== "string" || !record.project) throw new Error("the link has no project; run /gemini login");
    const token = await auth.token();
    if (typeof token !== "string" || !token) throw new Error("no token; run /gemini login");
    const buckets = await retrieveQuotaSummary(token, record.project, { timeoutMs: QUOTA_WAIT_MS, ...(transport ? { transport } : {}) });
    section = geminiSection({ buckets, tier, now: now() });
    geminiCache = { at: now(), key, section };
  } catch (e) {
    section = { ...failedSection("google", reasonOf(e)), plan: tier };
  }
  return section;
}

// What /usage draws before the reads finish: ChatGPT's section (it needs no call) and Gemini's
// loading line, for the providers signed in.
export function initialSections(deps = {}) {
  const out = [];
  for (const provider of signedInProviders(deps)) {
    if (provider === "openai") { const s = openaiUsageSection(deps); if (s) out.push(s); }
    else {
      let tier = null;
      try { tier = (deps.link ?? readLink)()?.tier ?? null; } catch {}
      out.push(loadingSection("google", tier));
    }
  }
  return out;
}

// Every signed-in provider's section, read now.
export async function providerSections(deps = {}) {
  const out = [];
  for (const provider of signedInProviders(deps)) {
    const s = provider === "openai" ? openaiUsageSection(deps) : await geminiUsageSection(deps);
    if (s) out.push(s);
  }
  return out;
}

// Tests: forget the snapshot and the Gemini read this process holds.
export function _resetUsage() {
  latest = null;
  geminiCache = null;
}
