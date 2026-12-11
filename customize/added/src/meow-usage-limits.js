// The other providers' plan usage for /usage (patch 90): what each vendor reports, read into one
// shape, and the section /usage draws for each provider. Pure: no I/O, no clock of its own (every
// time comes in as an argument), and nothing from the build, so its tests run from customize/.
//
// Where the numbers come from:
//   ChatGPT  the x-codex-* rate-limit headers OpenAI sends on a Responses reply, read as the Codex
//            CLI reads them on its own HTTP path (codex-rs/codex-api/src/rate_limits.rs,
//            parse_rate_limit_for_limit: <prefix>-primary-used-percent, -window-minutes and
//            -reset-at in Unix seconds, the same for secondary). The plan is the ID token's
//            "https://api.openai.com/auth".chatgpt_plan_type claim, where Codex reads it
//            (codex-rs/login/src/token_data.rs). No request is made for either.
//   Gemini   Code Assist's retrieveUserQuotaSummary, the call agy makes at its own start: per
//            bucket a remainingFraction and a resetTime (meow-gemini-api.js keeps the gemini-*
//            buckets). The plan is the tier loadCodeAssist gave at /gemini login (the link record).
//
// A section is { provider, title, plan, bars, notes, error, loading }: bars are
// { title, utilization (0..100), resetsAt (ISO string or null), weekly, reset (true when the
// reset time has passed since the numbers were taken) }, notes are dim lines, error is one dim
// line that stands for the whole section.

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v) => typeof v === "number" && Number.isFinite(v);

// ---- ChatGPT: the headers ---------------------------------------------------------------------------

export const CODEX_PREFIX = "x-codex";

function headerOf(headers, name) {
  try {
    if (headers && typeof headers.get === "function") return headers.get(name);
    if (isObject(headers)) {
      for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name) return Array.isArray(value) ? value[0] : value;
    }
  } catch {}
  return null;
}

// Codex's parse_header_f64 / parse_header_i64: a finite number, else nothing.
function numberHeader(headers, name, integer) {
  const raw = headerOf(headers, name);
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const n = Number(raw.trim());
  if (!Number.isFinite(n)) return null;
  return integer ? (Number.isInteger(n) ? n : null) : n;
}

// One window, as parse_rate_limit_window: none without a used percent, and none that carries
// nothing at all (0 %, no window length, no reset).
function codexWindow(headers, which) {
  const used = numberHeader(headers, `${CODEX_PREFIX}-${which}-used-percent`, false);
  if (used === null) return null;
  const windowMinutes = numberHeader(headers, `${CODEX_PREFIX}-${which}-window-minutes`, true);
  const resetsAt = numberHeader(headers, `${CODEX_PREFIX}-${which}-reset-at`, true);
  if (used === 0 && !windowMinutes && resetsAt === null) return null;
  return { usedPercent: used, windowMinutes, resetsAt };
}

// The default (codex) limit's two windows from a reply's headers (a fetch Headers or a plain
// object), or null when the reply carries neither.
export function codexLimitsFromHeaders(headers) {
  const primary = codexWindow(headers, "primary");
  const secondary = codexWindow(headers, "secondary");
  return primary || secondary ? { primary, secondary } : null;
}

// A snapshot as it is kept: the windows, the time it was taken (ms) and the account it belongs to.
export function cleanSnapshot(raw) {
  if (!isObject(raw) || typeof raw.clientId !== "string" || !raw.clientId || !finite(raw.at)) return null;
  const win = (w) => (isObject(w) && finite(w.usedPercent)
    ? { usedPercent: w.usedPercent, windowMinutes: Number.isInteger(w.windowMinutes) ? w.windowMinutes : null, resetsAt: Number.isInteger(w.resetsAt) ? w.resetsAt : null }
    : null);
  const primary = win(raw.primary), secondary = win(raw.secondary);
  if (!primary && !secondary) return null;
  return { clientId: raw.clientId, at: raw.at, primary, secondary };
}

// Whether two snapshots say the same (so an unchanged one is not written again).
export const sameLimits = (a, b) => JSON.stringify([a?.clientId, a?.primary, a?.secondary]) === JSON.stringify([b?.clientId, b?.primary, b?.secondary]);

// ---- ChatGPT: the plan --------------------------------------------------------------------------------

// Codex's PlanType values (codex-backend-openapi-models, rate_limit_status_payload.rs) as ChatGPT
// names them; an unknown value is shown with its first letter raised.
const PLAN_NAMES = {
  free: "Free", go: "Go", plus: "Plus", pro: "Pro", prolite: "Pro Lite", promax: "Pro Max", team: "Team",
  business: "Business", enterprise: "Enterprise", edu: "Edu", education: "Edu", free_workspace: "Free workspace",
};
export function planName(type) {
  if (typeof type !== "string" || !/^[a-z0-9_]{1,40}$/i.test(type)) return null;
  const key = type.toLowerCase();
  if (key === "guest" || key === "unknown") return null;
  return PLAN_NAMES[key] ?? key.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

// The plan claim of a stored ID token (verified when it was saved), or null. Only the payload is
// read; nothing is checked or sent anywhere.
export function planOfIdToken(idToken) {
  if (typeof idToken !== "string") return null;
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const auth = isObject(payload) ? payload["https://api.openai.com/auth"] : null;
    return planName(isObject(auth) ? auth.chatgpt_plan_type : null);
  } catch {
    return null;
  }
}

// ---- the windows' names -----------------------------------------------------------------------------

const SESSION_MINUTES = 300;
const WEEK_MINUTES = 10080;

// Upstream's own words for its two windows, else the window's length.
export function windowTitle(minutes) {
  if (minutes === SESSION_MINUTES) return "Current session";
  if (minutes === WEEK_MINUTES) return "Current week";
  if (!Number.isInteger(minutes) || minutes <= 0) return "Usage limit";
  if (minutes % 1440 === 0) return `${minutes / 1440}-day limit`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour limit`;
  return `${minutes}-minute limit`;
}

const clampPercent = (n) => Math.min(100, Math.max(0, n));

// "<n> min ago", "<n> h ago" or "<n> d ago"
export function ageText(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

// ---- the sections -------------------------------------------------------------------------------------

export const OPENAI_TITLE = "ChatGPT";
export const GEMINI_TITLE = "Gemini";
export const OPENAI_NONE = "No usage reported yet. OpenAI sends it with each GPT reply; send one and open /usage again.";

// snapshot: cleanSnapshot's, or null; plan: planOfIdToken's; now: ms.
export function openaiSection({ snapshot = null, plan = null, now }) {
  const section = { provider: "openai", title: OPENAI_TITLE, plan, bars: [], notes: [], error: null, loading: false };
  if (!snapshot) {
    section.notes.push(OPENAI_NONE);
    return section;
  }
  for (const w of [snapshot.primary, snapshot.secondary]) {
    if (!w) continue;
    const reset = w.resetsAt !== null && w.resetsAt * 1000 <= now;
    section.bars.push({
      title: windowTitle(w.windowMinutes),
      utilization: reset ? 0 : clampPercent(w.usedPercent),
      resetsAt: w.resetsAt === null ? null : new Date(w.resetsAt * 1000).toISOString(),
      weekly: Number.isInteger(w.windowMinutes) && w.windowMinutes >= 1440,
      reset,
    });
  }
  section.notes.push(`As of the last GPT reply, ${ageText(now - snapshot.at)}`);
  return section;
}

const GEMINI_WINDOWS = { "5h": SESSION_MINUTES, weekly: WEEK_MINUTES };
const windowRank = (w) => (w === "5h" ? 0 : w === "weekly" ? 1 : 2);

// buckets: retrieveQuotaSummary's ({ group, window, remaining, resetTime }); tier: the link's.
export function geminiSection({ buckets = [], tier = null, now }) {
  const section = { provider: "google", title: GEMINI_TITLE, plan: tier ?? null, bars: [], notes: [], error: null, loading: false };
  const groups = new Set(buckets.map((b) => b.group));
  for (const b of [...buckets].sort((x, y) => windowRank(x.window) - windowRank(y.window))) {
    const minutes = GEMINI_WINDOWS[b.window];
    const base = minutes ? windowTitle(minutes) : `${b.window} limit`;
    const resetMs = typeof b.resetTime === "string" ? Date.parse(b.resetTime) : NaN;
    section.bars.push({
      title: groups.size > 1 && b.group ? `${base} (${b.group})` : base,
      utilization: clampPercent((1 - b.remaining) * 100),
      resetsAt: Number.isNaN(resetMs) ? null : new Date(resetMs).toISOString(),
      weekly: b.window === "weekly",
      reset: false,
    });
  }
  if (!section.bars.length) section.notes.push("Google listed no Gemini quota for this account.");
  return section;
}

// A section that stands for a failed read: one dim line with the reason.
export function failedSection(provider, why) {
  const title = provider === "openai" ? OPENAI_TITLE : GEMINI_TITLE;
  const reason = String(why ?? "unknown reason").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
  return { provider, title, plan: null, bars: [], notes: [], error: `Couldn't read the ${title} usage (${reason.replace(/\.$/, "")}).`, loading: false };
}

// The section shown while a read is under way.
export function loadingSection(provider, plan = null) {
  const title = provider === "openai" ? OPENAI_TITLE : GEMINI_TITLE;
  return { provider, title, plan, bars: [], notes: [], error: null, loading: true };
}

// The heading of a section: "<title>" and, where the plan is known, "<plan> plan".
export function sectionHeading(section) {
  const plan = typeof section.plan === "string" && section.plan ? section.plan : null;
  if (!plan) return { title: section.title, plan: null };
  return { title: section.title, plan: /plan$/i.test(plan) ? plan : `${plan} plan` };
}

// The used share as upstream labels it ("<n>% used", rounded down).
export const usedLabel = (utilization) => `${Math.floor(clampPercent(utilization))}% used`;
