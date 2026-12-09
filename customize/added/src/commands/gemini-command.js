// /gemini: Gemini on your Antigravity plan, through agy's own Google login.
//
//   /gemini                  the same as status
//   /gemini login            link agy's login (read-only) and read the account's project, tier and models
//   /gemini status           the link, the token, the quota, this session's cache rate, the User-Agent, the risk
//   /gemini logout           unlink: the link record and the model list go, agy stays signed in
//   /gemini models [--refresh]   the cached model list (--refresh fetches it first)
//
// local-jsx like /openai: login, status and models --refresh can wait on the keyring, agy and
// Code Assist for the better part of two minutes, so each runs behind the one-line WorkPanel of
// commands/openai-command.js and ends by telling its text once through onDone. logout, models and
// the usage line answer at once. Meowcode never writes the keyring and never keeps agy's refresh
// token; nothing here prints or logs a token.
// ASCII only: a middle dot is written \u00b7.
import { jsx } from "../vendor/react/jsx-runtime.js";
import { logDebug } from "../utils/filesystem/safe-path-io.js";
import { geminiCacheSummary } from "../meow-cache-monitor.js";
import { AGY_UA_VERSION, GEMINI_USER_AGENT, fetchAvailableModels, loadCodeAssist, retrieveQuotaSummary } from "../meow-gemini-api.js";
import { AUTH_MESSAGES, GeminiAuthProblem, defaultGeminiDeps, geminiAuth, readLink, removeLink, writeLink } from "../meow-gemini-auth.js";
import { googleListedRows, readGoogleList, refreshGoogleList, removeGoogleList, writeGoogleList } from "../meow-gemini-models.js";
import { aliasTarget, effectiveSubagentProviders, registryEntry, reloadForeignList } from "../meow-models.js";
import { readSubagentSettings } from "../meow-subagent-settings.js";
// loaded for its side effect: it installs the proxy-aware transport the Code Assist calls use
import "../meow-provider-client.js";
import { RE_PICK, WorkPanel, dropped } from "./openai-command.js";

export const USAGE = "Usage: /gemini [login | status | logout | models [--refresh]]";
export const LINK_NOTICE = "Gemini runs on your Antigravity plan through agy's Google login. Google's Antigravity terms (section 6) call third-party use of this login a breach that can suspend the account, and suspensions have been reported. To be served at all, Meowcode's requests to Google identify as the Antigravity client, and Meowcode's system prompt goes in the first user message instead of the system instruction. Both raise the risk of action against your Google account.";
export const NOT_LINKED = "Gemini is not linked. Run /gemini login to link agy's Google login.";
export const RISK_LINE = "Google's terms forbid third-party use of this login; identifying as Antigravity and sending the system prompt in the first user message raise the risk of action against the account.";
const LOGGED_OUT = "Unlinked agy's Google login. agy stays signed in; Meowcode no longer reads it.";
const ALREADY_OUT = "Gemini is not linked.";
const VERSION_WAIT_MS = 5000;

const num = (n) => Number(n).toLocaleString("en-US");
const reasonOf = (e) => String(e?.message ?? e).replace(/\s+/g, " ").slice(0, 160);
const withoutDot = (text) => text.replace(/\.$/, "");
// "HTTP 403" for a Code Assist reply, else the message
const whyOf = (e) => (Number.isInteger(e?.status) ? `HTTP ${e.status}` : reasonOf(e));

// deps = { auth, transport, now, run, which, settings } are the stand-ins a test passes; each
// defaults to the process's own. `run` only starts `agy --version` (the auth has its own for the
// keyring); `which` only tells whether agy is on PATH.
function resolve(deps = {}) {
  return {
    auth: deps.auth ?? geminiAuth,
    now: deps.now ?? Date.now,
    run: deps.run ?? defaultGeminiDeps().run,
    which: deps.which ?? defaultGeminiDeps().which,
    settings: deps.settings ?? readSubagentSettings,
    send: deps.transport ? { transport: deps.transport } : {},
    transport: deps.transport,
  };
}

// ---- link -----------------------------------------------------------------------------------------

// Links agy's login: agy on PATH first (spec section 9, step 2: a fresh token would otherwise link
// with no agy to refresh it later), the keyring and agy through the auth (its problems reject as a
// GeminiAuthProblem), then the account's project and tier, the model list, and last the link record.
// An account with no project links nothing. An empty model list writes nothing, so a cache with rows
// is never emptied. Resolves { email, project, tier, models (the ids now cached), firstLink }.
export async function linkAgyLogin(deps = {}) {
  const { auth, now, send, which } = resolve(deps);
  if (!which("agy")) throw new GeminiAuthProblem("agy_missing");
  // a token read for an old link must never go to a new account's project (controller ruling, m11)
  auth.forget();
  const login = await auth.login();
  const { project, tier } = await loadCodeAssist(login.accessToken, send);
  if (!project) throw new GeminiAuthProblem("no_project");
  const rows = googleListedRows(await fetchAvailableModels(login.accessToken, project, send));
  if (rows.length) {
    writeGoogleList(rows, now());
    reloadForeignList();
  }
  const before = readLink();
  const at = new Date(now()).toISOString();
  writeLink({ version: 1, source: "agy-keyring", email: login.email, project, tier, linkedAt: at, noticeShownAt: before ? before.noticeShownAt : at });
  return { email: login.email, project, tier, models: (rows.length ? rows : readGoogleList()).map((row) => row.id), firstLink: before === null };
}

function linkedText(result) {
  const who = `${result.email ?? "unknown account"}, ${result.tier ?? "plan unknown"}`;
  const models = result.models.length
    ? `Gemini models: ${result.models.join(", ")}. Restart Meowcode to use them in /model and as the gemini alias.`
    : "Google listed no Gemini models for this account yet; /gemini models --refresh asks again.";
  return `Linked agy's Google login (${who}). ${models}`;
}

async function loginText(deps) {
  try {
    const result = await linkAgyLogin(deps);
    return result.firstLink ? `${LINK_NOTICE}\n\n${linkedText(result)}` : linkedText(result);
  } catch (e) {
    if (e instanceof GeminiAuthProblem) return e.message;
    try { logDebug(`[meow-provider] google: /gemini login failed (${whyOf(e)})`); } catch {}
    return `Couldn't read the account from Google (${whyOf(e)}). Nothing was linked.`;
  }
}

// ---- logout ---------------------------------------------------------------------------------------

function logoutText(deps) {
  const { auth } = resolve(deps);
  const linked = readLink() !== null;
  const listed = readGoogleList().length > 0;
  removeLink();
  removeGoogleList();
  if (listed) reloadForeignList();
  // what the auth holds in memory goes with the link
  auth.forget();
  return linked ? LOGGED_OUT : ALREADY_OUT;
}

// ---- status ---------------------------------------------------------------------------------------

const WINDOW_NAMES = { weekly: "weekly", "5h": "5-hour" };
const pct = (fraction) => `${(fraction * 100).toFixed(1)}%`;

export function quotaText(buckets) {
  if (!buckets.length) return "Quota: unavailable (Google listed no Gemini quota)";
  return `Quota (Gemini models): ${buckets.map((b) => `${WINDOW_NAMES[b.window] ?? b.window} ${pct(b.remaining)} left${b.resetTime ? `, resets ${b.resetTime}` : ""}`).join("; ")}`;
}

// the one line about this session's Gemini requests, from the cache monitor's summary
export function sessionText(summary) {
  if (!summary || !summary.requests) return "This session: no Gemini requests yet";
  const requests = `${num(summary.requests)} Gemini request${summary.requests === 1 ? "" : "s"}`;
  return summary.hitRate === null || summary.hitRate === undefined
    ? `This session: ${requests}, no cache rate yet`
    : `This session: ${requests}, ${num(summary.cachedTokens)} of ${num(summary.inputTokens)} input tokens cached (${Math.round(summary.hitRate * 100)}%)`;
}

// The installed agy's version, or null (not there, no output, or too slow).
async function installedAgyVersion(run) {
  try {
    const r = await run("agy", ["--version"], { timeoutMs: VERSION_WAIT_MS, readOutput: true });
    if (!r || r.missing || r.timedOut || r.code !== 0) return null;
    return /\d+(?:\.\d+)+/.exec(String(r.stdout ?? ""))?.[0] ?? null;
  } catch {
    return null;
  }
}

const tierOf = (link) => link.tier ?? "plan unknown";

// The gemini alias's frozen target, said once its list no longer holds it (the same hint /openai gives).
function droppedLine(rows) {
  let target = null;
  try { target = aliasTarget("gemini"); } catch {}
  return dropped(target, rows) ? `gemini: ${target} is no longer on your account's list; ${RE_PICK}.` : null;
}

async function statusText(deps) {
  const link = readLink();
  if (!link) return NOT_LINKED;
  const { auth, now, run, send } = resolve(deps);
  const version = installedAgyVersion(run);
  const lines = [`Linked: ${link.email ?? "unknown account"} (${tierOf(link)}), project ${link.project || "(none)"}`];
  let token = null;
  try {
    const login = await auth.login();
    token = login.accessToken;
    lines.push(`Token: valid for ${Math.max(0, Math.floor((login.expiresAt - now()) / 60000))} min; agy refreshes it`);
  } catch (e) {
    lines.push(`Token: unavailable (${withoutDot(reasonOf(e))})`);
  }
  if (token === null) lines.push("Quota: unavailable (no token)");
  else if (!link.project) lines.push(`Quota: unavailable (${withoutDot(AUTH_MESSAGES.no_project())})`);
  else {
    try {
      lines.push(quotaText(await retrieveQuotaSummary(token, link.project, send)));
    } catch (e) {
      lines.push(`Quota: unavailable (${whyOf(e)})`);
    }
  }
  const hint = droppedLine(readGoogleList());
  if (hint) lines.push(hint);
  lines.push(sessionText(geminiCacheSummary()), "An effort change costs one uncached request.");
  const installed = await version;
  lines.push(`Requests identify as Antigravity: ${GEMINI_USER_AGENT}${installed && installed !== AGY_UA_VERSION ? ` (installed agy is ${installed})` : ""}`, RISK_LINE);
  return lines.join("\n");
}

// ---- models ---------------------------------------------------------------------------------------

const yes = (flag) => (flag ? "yes" : "no");

// One row of the list: the cached row, with what the registry adds (the learned window, the docs facts).
export function modelLine(row, { subagents }) {
  let entry = null;
  try { entry = registryEntry(row.id); } catch {}
  const window = entry?.contextWindow ?? row.contextWindow;
  return `${row.id}  ${row.displayName}  levels ${row.effortLevels.join("/")} (default ${row.defaultEffort})  window ${window === undefined ? "unknown" : num(window)}  image ${yes(row.imageInput)} pdf ${yes(row.pdfInput)}  facts ${yes(entry?.hasFacts)}  subagents ${yes(subagents && entry?.hasFacts)}`;
}

function subagentsAllowed(settings) {
  try { return effectiveSubagentProviders(settings()).includes("google"); } catch { return false; }
}

async function modelsText(deps, { refresh }) {
  const link = readLink();
  if (!link) return NOT_LINKED;
  const { auth, now, settings } = resolve(deps);
  let note = null;
  if (refresh) {
    try {
      if (!link.project) throw new GeminiAuthProblem("no_project");
      const { accessToken } = await auth.login();
      const wrote = await refreshGoogleList({ token: accessToken, project: link.project, transport: deps.transport, now: now(), force: true, log: (line) => logDebug(line) });
      if (wrote) reloadForeignList();
      else note = "Google sent no models, so the cached list stays";
    } catch (e) {
      note = e instanceof GeminiAuthProblem ? withoutDot(e.message) : whyOf(e);
      try { logDebug(`[meow-provider] google: /gemini models --refresh did not refresh the list (${note})`); } catch {}
    }
  }
  const rows = readGoogleList();
  const allowed = subagentsAllowed(settings);
  const lines = rows.map((row) => modelLine(row, { subagents: allowed }));
  if (!rows.length) lines.push("No Gemini models are cached yet. /gemini models --refresh fetches them.");
  if (note) lines.push(`Couldn't refresh the list (${note}).`);
  const hint = droppedLine(rows);
  if (hint) lines.push(hint);
  return lines.join("\n");
}

// ---- the command ----------------------------------------------------------------------------------

// The text of `/gemini <words>`; `deps` as resolve() lists them.
export async function geminiCommandText(words, deps = {}) {
  const sub = words[0] ?? "status";
  if (words.length === 0 || (sub === "status" && words.length === 1)) return statusText(deps);
  if (sub === "login" && words.length === 1) return loginText(deps);
  if (sub === "logout" && words.length === 1) return logoutText(deps);
  if (sub === "models" && (words.length === 1 || (words.length === 2 && words[1] === "--refresh"))) return modelsText(deps, { refresh: words.length === 2 });
  return USAGE;
}

// What a subcommand shows while it works, or null when it answers at once.
export function waitingPanel(words) {
  const sub = words[0] ?? "status";
  if (sub === "login" && words.length === 1) return { line: "Linking agy's Google login\u2026", failure: "Couldn't link agy's login" };
  if ((sub === "status" && words.length === 1) || words.length === 0) return { line: "Reading Google's quota\u2026", failure: "Couldn't read the Gemini status" };
  if (sub === "models" && words.length === 2 && words[1] === "--refresh") return { line: "Listing Gemini models\u2026", failure: "Couldn't list the Gemini models" };
  return null;
}

export const call = async (onDone, ctx, args) => {
  const words = String(args ?? "").trim().split(/\s+/).filter(Boolean);
  const panel = waitingPanel(words);
  if (panel) return jsx(WorkPanel, { ...panel, work: () => geminiCommandText(words), onDone });
  onDone(await geminiCommandText(words), { display: "system" });
  return null;
};

export default { call };
