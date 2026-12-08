// /openai: sign in with ChatGPT for GPT models.
//
//   /openai                  the same as status
//   /openai status           the sign-in, the gpt alias, the model list and this session's cache rate
//   /openai login [--new]    sign in in the browser (--new registers this machine anew)
//   /openai logout           revoke the sign-in at OpenAI and clear the local tokens
//   /openai models           refresh the plan's model list and show it
//
// status and the usage answer through onDone at once. login is a local-jsx panel like /update's: a
// notice before the very first sign-in, then the browser opens and the panel waits for the
// callback. models and logout show a one-line panel while they work (a token wait and a list fetch,
// or a revoke, can take a while) and answer through onDone when they are done.
// The sign-in URL can carry the saved ID token (id_token_hint), so only the browser gets it whole:
// the panel shows the URL without that parameter, and no log line carries either one.
// ASCII only: a middle dot is written \u00b7.
import { jsx, jsxs } from "../vendor/react/jsx-runtime.js";
import { Box2 as Box, Ansi as Text } from "../vendor/ink/screen-renderer.js";
import { useEffect, useRef, useState } from "../vendor/react/react.js";
import { useKeybindings } from "../ui/hooks/keybindings/double-press-keybinding.js";
import { openUrlAndCheck } from "../platform/desktop/open-url.js";
import { acquireFileLock } from "../settings/policy/managed-settings-policy.js";
import { logDebug } from "../utils/filesystem/safe-path-io.js";
import { cacheSummary } from "../meow-cache-monitor.js";
import { aliasTarget, reloadForeignList } from "../meow-models.js";
import { EXPIRY_SKEW_S, activeRecord, beginLogin, isSignedIn, logout, readStore } from "../meow-openai-auth.js";
import { fetchModelList, readModelCache, writeModelCache } from "../meow-openai-models.js";
import { openaiAuth, tokenTransport } from "../meow-provider-client.js";
import { abortProviderRequests } from "../meow-provider-fetch.js";

export const USAGE = "Usage: /openai login [--new] | status | logout | models";
export const NOTICE = {
  title: "You're using your ChatGPT plan",
  body: "GPT models in Meowcode run on your ChatGPT plan and count toward its usage limits, as in Codex. Manage usage: https://chatgpt.com/settings/usage",
  action: "Continue with ChatGPT",
};
const USAGE_URL = "https://chatgpt.com/settings/usage";
const NOT_SIGNED_IN = "Not signed in to ChatGPT.";
const MODEL_LIST_WAIT_MS = 30000;
const DOT = " \u00b7 ";
export const NOTICE_HINT = `enter ${NOTICE.action}${DOT}esc cancel`;

// The three lines of the panel while it waits for the browser.
export const waitingLines = (url) => [
  "Opening your browser to sign in with ChatGPT. If it doesn't open, go to:",
  url,
  "Waiting for the sign-in (10 minutes). esc cancels.",
];

const num = (n) => Number(n).toLocaleString("en-US");

// "<m> min" under an hour, else "<h> h"
function ageText(seconds) {
  const s = Math.max(0, seconds);
  return s < 3600 ? `${Math.max(1, Math.floor(s / 60))} min` : `${Math.floor(s / 3600)} h`;
}

// ---- the texts ---------------------------------------------------------------------------------

// The gpt alias keeps its target for the whole process (aliasTarget), even once a refresh drops
// it from the list: /model gpt is then refused until a restart picks the target again.
export const RE_PICK = "restart Meowcode to re-pick";
// Ids compare without case (the registry keys them in lower case, a list may not); no rows at all
// says nothing about the target.
export const dropped = (target, rows) =>
  typeof target === "string" && Array.isArray(rows) && rows.length > 0 && !rows.some((row) => typeof row?.id === "string" && row.id.toLowerCase() === target.toLowerCase());

// store: the token file as readStore gives it (or null); now: ms; summary: cacheSummary();
// target: what the gpt alias resolves to (or null); modelCache: readModelCache's { fetchedAt, rows }.
export function statusText({ store = null, now = Date.now(), summary = null, target = null, modelCache = null } = {}) {
  if (!isSignedIn(store)) return `${NOT_SIGNED_IN} Run /openai login.`;
  const record = activeRecord(store);
  const nowS = Math.floor(now / 1000);
  const lines = [`Signed in to ChatGPT${record.email ? ` as ${record.email}` : ""}`, `Using ChatGPT plan. Manage usage: ${USAGE_URL}`];
  const left = Number.isFinite(record.expires_at) && typeof record.access_token === "string" && record.access_token !== "" ? record.expires_at - nowS : -1;
  lines.push(left > EXPIRY_SKEW_S ? `Access token valid for ${Math.floor(left / 60)} min (refreshed automatically)` : "Access token expired; the next GPT request refreshes it");
  lines.push(!target ? "gpt: no model yet (run /openai models)"
    : dropped(target, modelCache?.rows) ? `gpt: ${target} (no longer on your plan's list; ${RE_PICK})` : `gpt: ${target}`);
  lines.push(modelCache ? `Models: ${modelCache.rows.length} on your plan, listed ${ageText(nowS - modelCache.fetchedAt)} ago` : "Models: none listed yet (run /openai models)");
  if (!summary || !summary.requests) lines.push("This session: no GPT requests yet");
  else {
    const requests = `${num(summary.requests)} GPT request${summary.requests === 1 ? "" : "s"}`;
    lines.push(summary.hitRate === null || summary.hitRate === undefined
      ? `This session: ${requests}, no cache rate yet`
      : `This session: ${requests}, ${num(summary.inputTokens)} input tokens, ${num(summary.cachedTokens)} cached (${Math.round(summary.hitRate * 100)}%)`);
  }
  lines.push("A mid-session /effort change costs one uncached request.");
  return lines.join("\n");
}

// rows: the registry's listed rows; target: the gpt alias's id; refreshed: this list is from a
// refresh just made, else it is the cached one and `why` says why the refresh failed (`fetchedAt`
// and `now` give its age).
export function modelsText({ rows = [], target = null, refreshed = true, why = "", fetchedAt = null, now = Date.now() } = {}) {
  const lines = ["GPT models on your ChatGPT plan"];
  for (const row of rows) {
    const levels = row.effortLevels.map((level) => (level === row.defaultEffort ? `${level}*` : level)).join(" ");
    lines.push(`${row.id}  ${row.displayName}  ${Math.round(row.contextWindow / 1000)}k  ${levels}${typeof target === "string" && row.id.toLowerCase() === target.toLowerCase() ? "  (gpt)" : ""}`);
  }
  if (dropped(target, rows)) lines.push(`gpt: ${target} is no longer on your plan's list; ${RE_PICK}.`);
  if (refreshed) lines.push("Listed now.");
  else if (typeof fetchedAt === "number") lines.push(`Couldn't refresh the list (${why}); showing the one from ${ageText(Math.floor(now / 1000) - fetchedAt)} ago.`);
  else lines.push(`Couldn't refresh the list (${why}); no list is saved yet.`);
  return lines.join("\n");
}

export function logoutText(result) {
  if (!result?.wasSignedIn) return NOT_SIGNED_IN;
  if (result.revoked) return "Signed out of ChatGPT. The sign-in was revoked at OpenAI.";
  return `Signed out of ChatGPT. Revoking it at OpenAI didn't work (${result.why}); the local tokens are cleared.`;
}

export function loginResultText(result) {
  if (!result?.ok) return `ChatGPT sign-in failed: ${result?.reason}`;
  return `Signed in to ChatGPT as ${result.email}. Using ChatGPT plan.\n${result.models} GPT model(s) on your plan. Restart Meowcode to apply this to /model and the gpt alias.`;
}

const reasonOf = (e) => String(e?.message ?? e).replace(/\s+/g, " ").slice(0, 120);

// ---- the subcommands ---------------------------------------------------------------------------

export function status({ now = Date.now() } = {}) {
  const store = readStore();
  const signedIn = isSignedIn(store);
  return statusText({
    store, now, summary: cacheSummary(),
    target: signedIn ? aliasTarget("gpt") : null,
    modelCache: signedIn ? readModelCache(store.active_client_id) : null,
  });
}

// Refreshes the list (a token first, which may refresh it: the user asked), then shows it. On a
// failure the cached list is shown with why the refresh failed.
export async function models({ now = Date.now } = {}) {
  const store = readStore();
  if (!isSignedIn(store)) return `${NOT_SIGNED_IN} Run /openai login.`;
  const clientId = store.active_client_id;
  let why = null;
  try {
    const token = await openaiAuth.token();
    if (!token) throw new Error("the sign-in is no longer valid; run /openai login");
    const rows = await fetchModelList({ token, fetchImpl: (url, init) => tokenTransport(url, { ...init, signal: AbortSignal.timeout(MODEL_LIST_WAIT_MS) }) });
    if (!rows.length) throw new Error("the list came back empty");
    writeModelCache(clientId, rows, { nowS: Math.floor(now() / 1000) });
    reloadForeignList();
  } catch (e) {
    why = reasonOf(e);
    try { logDebug(`[meow-provider] openai: /openai models did not refresh the list (${why})`); } catch {}
  }
  const cached = readModelCache(clientId);
  const target = aliasTarget("gpt");
  if (!cached) return modelsText({ rows: [], why, refreshed: false });
  return modelsText({ rows: cached.rows, target, refreshed: why === null, why, fetchedAt: cached.fetchedAt, now: now() });
}

export async function signOut() {
  const lock = (file, opts) => acquireFileLock(file, opts);
  const result = await logout({ fetchImpl: tokenTransport, lock, log: logDebug }, {
    abort: () => abortProviderRequests("openai", { kind: "terminal", code: "signed_out", message: "Signed out of ChatGPT: run `/openai login`" }),
  });
  return logoutText(result);
}

// ---- the sign-in -------------------------------------------------------------------------------

// The URL with the saved ID token left out, for the screen.
export function shownUrl(url) {
  try {
    const u = new URL(url);
    u.searchParams.delete("id_token_hint");
    return u.toString();
  } catch {
    return String(url).replace(/([?&])id_token_hint=[^&]*&?/, "$1").replace(/[?&]$/, "");
  }
}

// Whether no account has ever signed in here (the notice comes before the first one only).
export const isFirstSignIn = (store) => Object.keys(store?.accounts ?? {}).length === 0;

// Starts a sign-in: the listener is up and the URL exists; the browser opens when open() is called.
// Resolves { url (whole: for the browser only), shown (for the screen), done, cancel, open }.
// `port`, `begin`, `openUrl` and `log` are the stand-ins a test passes.
export async function startLogin({ fresh = false, port, begin = beginLogin, openUrl = openUrlAndCheck, log = logDebug } = {}) {
  const lock = (file, opts) => acquireFileLock(file, opts);
  const session = await begin({ fetchImpl: tokenTransport, lock, now: Date.now, log }, { fresh, ...(port === undefined ? {} : { port }) });
  const open = async () => {
    let ok = false;
    try { ok = (await openUrl(session.url)) === true; } catch {}
    if (!ok) { try { log("openai sign-in: the browser did not open"); } catch {} }
    return ok;
  };
  return { url: session.url, shown: shownUrl(session.url), done: session.done, cancel: session.cancel, open };
}

function Hint({ children }) {
  return jsx(Text, { dimColor: true, children });
}

// The sign-in's life apart from the screen: at most one start, whatever the number of Enters;
// onChange(phase, shown) tells the panel ("starting", then "waiting" with the URL to show);
// onDone gets the final text once. close() is the panel going away: the sign-in stops.
export function createLoginFlow({ fresh = false, start = startLogin, onChange = () => {}, onDone }) {
  let started = false, session = null, closed = false;
  const finish = (text) => {
    if (closed) return;
    closed = true;
    onDone(text, { display: "system" });
  };
  return {
    begin() {
      if (started || closed) return false;   // a second Enter before the screen has changed
      started = true;
      onChange("starting");
      start({ fresh }).then((made) => {
        if (closed) { made.cancel(); return; }
        session = made;
        onChange("waiting", made.shown);
        made.open();
        made.done.then((result) => finish(loginResultText(result)));
      }, (e) => finish(loginResultText({ ok: false, reason: `Couldn't start it (${reasonOf(e)}).` })));
      return true;
    },
    cancel() {
      if (session) session.cancel(); // its done answers "cancelled" and closes the panel
      else finish(loginResultText({ ok: false, reason: "The sign-in was cancelled." }));
    },
    close() {
      const was = closed;
      closed = true;
      if (!was) session?.cancel();
    },
  };
}

// What /openai login shows where the prompt was.
function LoginPanel({ fresh, notice, onDone }) {
  const [phase, setPhase] = useState(notice ? "notice" : "starting");
  const [shown, setShown] = useState(null);
  const flow = useRef(null);
  flow.current ??= createLoginFlow({ fresh, onDone, onChange: (next, url) => { setPhase(next); if (url !== undefined) setShown(url); } });
  useEffect(() => {
    if (!notice) flow.current.begin();
    // closed by something else (the dialog host, a new session) while waiting: the sign-in stops
    return () => flow.current.close();
  }, []);
  useKeybindings({
    "select:accept": () => { if (phase === "notice") flow.current.begin(); },
    "select:cancel": () => flow.current.cancel(),
  }, { context: "Select" });

  if (phase === "notice") {
    return jsxs(Box, { flexDirection: "column", paddingX: 1, children: [
      jsx(Text, { bold: true, color: "meow_body", children: NOTICE.title }),
      jsx(Text, { children: NOTICE.body }),
      jsx(Hint, { children: NOTICE_HINT }),
    ] });
  }
  if (phase === "starting") return jsx(Hint, { children: "  Starting the ChatGPT sign-in. esc cancels." });
  const [opening, url, waiting] = waitingLines(shown);
  return jsxs(Box, { flexDirection: "column", paddingX: 1, children: [
    jsx(Text, { children: opening }),
    jsx(Text, { color: "suggestion", children: url }),
    jsx(Hint, { children: waiting }),
  ] });
}

// ---- the work behind a wait ----------------------------------------------------------------------

// Runs `work` (it resolves the text to show) and tells onDone once, as a system message. A work
// that throws is told as `<failure> (<why>).`. close() is the panel going away: the work still
// finishes (it may be a revoke or a token refresh), only the telling stops.
export function runWork({ work, failure, onDone }) {
  let closed = false;
  const finish = (text) => {
    if (closed) return;
    closed = true;
    onDone(text, { display: "system" });
  };
  Promise.resolve().then(work).then(finish, (e) => finish(`${failure} (${reasonOf(e)}).`));
  return { close() { closed = true; } };
}

// The one line /openai models and /openai logout show while they work. Esc does not stop the work,
// it says so.
export function WorkPanel({ line, work, failure, onDone }) {
  const [noted, setNoted] = useState(false);
  useEffect(() => {
    const run = runWork({ work, failure, onDone });
    return () => run.close();
  }, []);
  useKeybindings({ "select:cancel": () => setNoted(true) }, { context: "Select" });
  return jsxs(Box, { flexDirection: "column", children: [
    jsx(Hint, { children: `  ${line}` }),
    noted ? jsx(Hint, { children: "  esc doesn't stop this; it finishes on its own." }) : null,
  ] });
}

// ---- the command -------------------------------------------------------------------------------

export const call = async (onDone, ctx, args) => {
  const words = String(args ?? "").trim().split(/\s+/).filter(Boolean);
  const say = (value) => { onDone(value, { display: "system" }); return null; };
  const sub = words[0] ?? "status";
  if (words.length === 0 || (sub === "status" && words.length === 1)) return say(status());
  if (sub === "models" && words.length === 1) {
    return jsx(WorkPanel, { line: "Listing GPT models on your ChatGPT plan...", work: () => models(), failure: "Couldn't list the models", onDone });
  }
  if (sub === "logout" && words.length === 1) {
    return jsx(WorkPanel, { line: "Signing out of ChatGPT...", work: () => signOut(), failure: "Couldn't sign out", onDone });
  }
  if (sub === "login" && (words.length === 1 || (words.length === 2 && words[1] === "--new"))) {
    return jsx(LoginPanel, { fresh: words[1] === "--new", notice: isFirstSignIn(readStore()), onDone });
  }
  return say(USAGE);
};

export default { call };
