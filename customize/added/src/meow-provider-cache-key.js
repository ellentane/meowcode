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
// race both end up reading the one file that won. When the file can't be read or made, the salt
// lives in this process only: keys stay stable for the process and never fall back to the raw
// id. ASCII only.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SALT_FILE = "cache-key-salt";
const SALT = /^[0-9a-f]{64}$/;

export function saltFilePath() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "providers", SALT_FILE);
}

function readSalt(file) {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return SALT.test(text) ? text : null;
  } catch {
    return null;
  }
}

function makeSalt(file) {
  const salt = crypto.randomBytes(32).toString("hex");
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, `${salt}\n`, { mode: 0o600, flag: "wx" });
    try {
      fs.linkSync(temp, file);
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  } catch {
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {}
  }
  return readSalt(file);
}

let memo = null;
function installSalt() {
  const file = saltFilePath();
  if (memo?.file === file) return memo.salt;
  let salt = readSalt(file);
  if (!salt && !fs.existsSync(file)) salt = makeSalt(file);
  memo = { file, salt: salt ?? crypto.randomBytes(32).toString("hex") };
  return memo.salt;
}

// Tests only: forget the salt read, so the next key reads the file again.
export function _resetCacheKeySalt() {
  memo = null;
}

// The key for `id` under `salt`: an HMAC-SHA256, shaped as a version 4 UUID.
export function deriveCacheKey(salt, id) {
  const hex = crypto.createHmac("sha256", salt).update(String(id)).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// The provider cache key for an upstream session or agent id; null when there is no id.
export function providerCacheKey(id) {
  if (typeof id !== "string" || !id) return null;
  return deriveCacheKey(installSalt(), id);
}
