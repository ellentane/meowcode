import "./provider-env.js";
// The first import of every test that touches the OpenAI provider: it builds on provider-env.js
// (a throwaway CLAUDE_CONFIG_DIR) and refuses to go on unless that directory really is a temp
// one, because the owner's real providers/openai.json holds a live ChatGPT sign-in. Everything
// here that deletes or writes goes through assertTemp first.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { providersDir } from "../../customize/added/src/meow-openai-auth.js";
import { configDir } from "./provider-env.js";

// realpath of the nearest existing ancestor plus the rest, so a path that is not there yet (or a
// symlink into the real config) is judged by where it would really land.
function resolved(p) {
  const rest = [];
  let cur = path.resolve(p);
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch {}
    const up = path.dirname(cur);
    if (up === cur) return path.join(cur, ...rest.reverse());
    rest.push(path.basename(cur));
    cur = up;
  }
}
const underTemp = (p) => resolved(p).startsWith(fs.realpathSync(os.tmpdir()) + path.sep);

if (!process.env.CLAUDE_CONFIG_DIR || !underTemp(process.env.CLAUDE_CONFIG_DIR)) throw new Error("openai-env: CLAUDE_CONFIG_DIR is not a temp dir");

export { configDir };

// The only way a test empties the providers directory (never a raw rmSync).
export function cleanProviders() {
  const dir = providersDir();
  if (!underTemp(dir)) throw new Error(`openai-env: ${dir} is not under the temp dir, refusing to remove it`);
  fs.rmSync(dir, { recursive: true, force: true });
}

export const CLIENT = "oaiapp_test0001";
export const SCOPE_LIST = ["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"];

// A synthetic copy of the live test's version 1 layout (live-test.js newStore/cmdLogin); no real
// values. expires_at is in milliseconds and earliest_refresh_at in seconds, as the live file has them.
export const V1_STORE = {
  version: 1, ext_agent_host_id: "urn:uuid:00000000-0000-4000-8000-000000000001", host_id_created_at: "2026-11-26T17:39:00.000Z",
  active_subject: "user-1", pending: null,
  accounts: { "user-1": { issuer: "https://auth.openai.com", subject: "user-1", email: "test@example.com", client_id: "oaiapp_test0001",
    ext_agent_host_id: "urn:uuid:00000000-0000-4000-8000-000000000001", id_token: "idt-1", access_token: "at-1", refresh_token: "rt-1",
    token_type: "Bearer", expires_in: 3600, expires_at: 1795718043000, earliest_refresh_at: 1795718043, scopes: SCOPE_LIST,
    plan_usage_enabled: true, saved_at: "2026-11-28T14:55:00.000Z", previous_client_ids: [],
    login_checks: { signature: true, issuer: true, audience: true, expiry: true, nonce: true, scope_plan: true, mode: "new-registration", at: "2026-11-26T17:40:03.821Z" } } },
};

// A version 2 record (times in Unix seconds) for the default test account.
export const v2Record = (over = {}) => ({ ...JSON.parse(JSON.stringify(V1_STORE.accounts["user-1"])), expires_at: 1795718043, ...over });

// Writes a version 2 providers/openai.json under `dir`, which must be a temp dir. `rows` and
// `fetchedAt` are for the model cache that Task 4 adds; until then they are accepted and unused.
export function seedOpenAI(dir, opts = {}) {
  if (!underTemp(dir)) throw new Error(`openai-env: seedOpenAI refuses ${dir}: not under the temp dir`);
  const nowS = Math.floor(Date.now() / 1000);
  const { clientId = CLIENT, subject = "user-1", email = "test@example.com", accessToken = "at-1", refreshToken = "rt-1",
    expiresAt = nowS + 3600, earliestRefreshAt = null, signedIn = true } = opts;
  const record = v2Record({ client_id: clientId, subject, email,
    id_token: signedIn ? "idt-1" : null, access_token: signedIn ? accessToken : null, refresh_token: signedIn ? refreshToken : null,
    expires_at: expiresAt, earliest_refresh_at: earliestRefreshAt });
  const { active_subject, accounts, ...host } = V1_STORE;
  const store = { ...host, version: 2, active_client_id: clientId, accounts: { [clientId]: record } };
  const providers = path.join(dir, "providers");
  fs.mkdirSync(providers, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(providers, "openai.json"), JSON.stringify(store, null, 2), { mode: 0o600 });
}

// An in-process stand-in for upstream's acquireFileLock: the same `<file>.lock` directory,
// made without creating parents (so a path that locks before its directory exists fails here as
// it does with the real helper), retried every 20 ms for up to 2 s. Resolves to the release.
export async function dirLock(file) {
  const lock = `${file}.lock`, deadline = Date.now() + 2000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== "EEXIST" || Date.now() >= deadline) throw e;
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  return () => { try { fs.rmdirSync(lock); } catch {} };
}
