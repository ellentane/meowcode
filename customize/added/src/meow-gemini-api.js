// The Code Assist calls other than generation (spec section 7): loadCodeAssist, fetchAvailableModels
// and retrieveUserQuotaSummary, with the host, the three fixed headers and agy's User-Agent that
// every Code Assist request, generation included, sends.
//
// Pure: it imports only the provider leaf (meow-provider-errors.js), and does I/O only through the
// transport it is given or the one installed with setGeminiTransport.
import { loopbackOverride } from "./meow-provider-errors.js";

// The one host (spec section 7): no fallback host, ever.
export const GEMINI_HOST = "https://daily-cloudcode-pa.googleapis.com";

// MEOWCODE_GEMINI_BASE_URL is honoured only for a 127.0.0.1 or localhost URL (the leaf's rule), so
// a stray setting can never send the token to another host.
export const geminiBaseUrl = () => loopbackOverride(process.env.MEOWCODE_GEMINI_BASE_URL, GEMINI_HOST);

// agy's User-Agent (owner decision, spec section 7): without an `antigravity/` one every call is
// refused. The version and cl are kept by hand from the last relay capture of agy; the platform
// and architecture are the running ones, in Go's names.
export const AGY_UA_VERSION = "1.5.21";
export const AGY_UA_CL = "1033148117";
const GO_OS = { win32: "windows" };
const GO_ARCH = { x64: "amd64", ia32: "386" };
export function geminiUserAgent(platform = process.platform, arch = process.arch) {
  const os = GO_OS[platform] ?? platform, goArch = GO_ARCH[arch] ?? arch;
  return `antigravity/cli/${AGY_UA_VERSION} (aidev_client; os_type=${os}; arch=${goArch}; cl=${AGY_UA_CL}; auth_method=consumer; datacollection_opt_in=false; host_path=unknown/unknown)`;
}
export const GEMINI_USER_AGENT = geminiUserAgent();

// Exactly these three headers, on every Code Assist request: nothing else of agy's is copied.
export const geminiHeaders = (token) => ({ authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": GEMINI_USER_AGENT });

// The transport for the calls here: the global fetch until the composition root installs its
// proxy- and CA-aware one; null puts the global fetch back.
let transport = null;
export function setGeminiTransport(fetchImpl) {
  transport = typeof fetchImpl === "function" ? fetchImpl : null;
}
export const geminiTransport = () => transport ?? globalThis.fetch;

// A non-2xx reply, or a 2xx one that is not JSON. `text` is the reply body, kept as a field for the
// caller to classify; the message never carries it.
const TEXT_MAX = 4000;
export class CodeAssistError extends Error {
  constructor(method, status, text) {
    super(`Code Assist ${method}: HTTP ${status}`);
    this.name = "CodeAssistError";
    this.status = status;
    this.text = String(text ?? "").slice(0, TEXT_MAX);
  }
}

// POST <base>/v1internal:<method> with the JSON body; resolves to the reply's JSON. A call that
// outlasts timeoutMs is aborted and rejects.
export async function codeAssist(method, body, { token, transport: send = geminiTransport(), timeoutMs = 20000 } = {}) {
  const res = await send(`${geminiBaseUrl()}/v1internal:${method}`, {
    method: "POST", headers: geminiHeaders(token), body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new CodeAssistError(method, res.status, text);
  try {
    return JSON.parse(text);
  } catch {
    throw new CodeAssistError(method, res.status, "the reply is not JSON");
  }
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const nameOf = (tier) => (isObject(tier) && typeof tier.name === "string" && tier.name ? tier.name : null);

// The account's project (a string, or an object with a string id) and plan tier (the paid tier's
// name, else the current tier's).
export async function loadCodeAssist(token, deps = {}) {
  const reply = await codeAssist("loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } }, { ...deps, token });
  const raw = isObject(reply) ? reply.cloudaicompanionProject : null;
  const project = typeof raw === "string" && raw ? raw : isObject(raw) && typeof raw.id === "string" && raw.id ? raw.id : null;
  return { project, tier: isObject(reply) ? nameOf(reply.paidTier) ?? nameOf(reply.currentTier) : null };
}

// The account's model list as Google sends it (meow-gemini-models.js parses it).
export function fetchAvailableModels(token, project, deps = {}) {
  return codeAssist("fetchAvailableModels", { project }, { ...deps, token });
}

// The Gemini quota buckets (bucketId gemini-*), each with its group's name, its window, the share
// left and the reset time. A malformed group or bucket is left out.
export async function retrieveQuotaSummary(token, project, deps = {}) {
  const reply = await codeAssist("retrieveUserQuotaSummary", { project }, { ...deps, token });
  const out = [];
  for (const group of isObject(reply) && Array.isArray(reply.groups) ? reply.groups : []) {
    if (!isObject(group) || !Array.isArray(group.buckets)) continue;
    for (const b of group.buckets) {
      if (!isObject(b) || typeof b.bucketId !== "string" || !b.bucketId.startsWith("gemini-")) continue;
      if (typeof b.remainingFraction !== "number" || !Number.isFinite(b.remainingFraction) || typeof b.window !== "string") continue;
      out.push({ group: typeof group.displayName === "string" ? group.displayName : "", window: b.window, remaining: b.remainingFraction, resetTime: typeof b.resetTime === "string" ? b.resetTime : null });
    }
  }
  return out;
}
