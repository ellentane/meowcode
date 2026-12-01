// The cache key a provider sees (ctx.cacheKey, sent as OpenAI's session-id header in Plan 1b).
// Upstream keys a session by its session id, and a subagent by its own agent id, and the
// first-party API receives both in telemetry and request headers. A provider must not get the
// same UUID, or the two could be joined. The key is therefore an HMAC of that id under a random
// per-install salt: the same id always gives the same key, so a session keeps one key across
// retries, follow-ups, resume and the forks that share its prefix (ruling 15), and caching is
// unaffected.
//
// The salt is 32 random bytes, hex, in <config dir>/providers/cache-key-salt, mode 0600,
// created once: written to a temporary file and hard-linked into place, so two processes that
// race both end up reading the one file that won (where the filesystem refuses a hard link, with
// EPERM, the temporary file is renamed into place instead, which is atomic too). A file that
// exists but is unreadable or not a salt is replaced the same way, by a rename, so a bad file
// costs the provider's prompt cache once, not on every restart. Only when no salt can be had in
// the file does the salt live in this process alone: keys stay stable for the process and never
// fall back to the raw id, and that is logged once through the log the caller gives, as one line
// naming the file and the reason, because every restart then sends a different key and the
// provider's cache starts over. ASCII only.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SALT_FILE = "cache-key-salt";
const SALT = /^[0-9a-f]{64}$/;

export function saltFilePath() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "providers", SALT_FILE);
}

// { salt } for a good file, { missing: true } for none, { reason } for one that can't be used.
function readSalt(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8").trim();
  } catch (err) {
    return err?.code === "ENOENT" ? { missing: true } : { reason: `unreadable (${err?.code ?? err?.message})` };
  }
  return SALT.test(text) ? { salt: text } : { reason: "not 64 hex digits" };
}

// Put `salt` in `file` through a temporary file: a hard link when the file is to be made (the
// first to link wins), a rename when a bad one is to be replaced. Null when done, else the error's code.
function persistSalt(file, salt, replace) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, `${salt}\n`, { mode: 0o600, flag: "wx" });
    if (replace) {
      if (readSalt(file).salt) return null; // another process repaired it first
      fs.renameSync(temp, file);
      return null;
    }
    try {
      fs.linkSync(temp, file);
    } catch (err) {
      if (err?.code === "EEXIST") return null;
      if (err?.code !== "EPERM") throw err;
      if (!readSalt(file).missing) return null; // another process made it meanwhile
      fs.renameSync(temp, file);
    }
    return null;
  } catch (err) {
    return err?.code ?? err?.message ?? "error";
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {}
  }
}

let memo = null;
const logged = new Set();
function installSalt(log) {
  const file = saltFilePath();
  if (memo?.file === file) return memo.salt;
  const found = readSalt(file);
  let salt = found.salt ?? null;
  let reason = found.reason ?? null;
  if (!salt) {
    const failed = persistSalt(file, crypto.randomBytes(32).toString("hex"), !found.missing);
    reason = failed ? (found.reason ? `${found.reason}, and replacing it failed (${failed})` : `cannot be written (${failed})`) : reason;
    // whichever salt is in the file now, ours or the one a racing process put there first
    const now = readSalt(file);
    salt = now.salt ?? null;
    reason = salt ? null : (reason ?? now.reason ?? "no salt file could be made");
  }
  if (!salt) {
    salt = crypto.randomBytes(32).toString("hex");
    if (!logged.has(file)) {
      logged.add(file);
      try {
        log?.(`[meow-provider] cache key salt file ${file}: ${reason}; using a salt for this process only, so the provider's prompt cache starts over on every restart`);
      } catch {}
    }
  }
  memo = { file, salt };
  return salt;
}

// Tests only: forget the salt read, so the next key reads the file again.
export function _resetCacheKeySalt() {
  memo = null;
  logged.clear();
}

// The key for `id` under `salt`: an HMAC-SHA256, shaped as a version 4 UUID.
export function deriveCacheKey(salt, id) {
  const hex = crypto.createHmac("sha256", salt).update(String(id)).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// The provider cache key for an upstream session or agent id; null when there is no id. `log`
// (a function of one line) hears of a salt that could not be kept in its file.
export function providerCacheKey(id, log) {
  if (typeof id !== "string" || !id) return null;
  return deriveCacheKey(installSalt(log), id);
}
