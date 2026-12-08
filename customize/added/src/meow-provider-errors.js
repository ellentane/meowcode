// The provider modules' shared leaf: what more than one provider needs at load time. It
// imports only node built-ins, none of this repo's modules, so a class that extends
// ProviderAuthError never meets an uninitialised binding, whichever provider module loads first
// (meow-openai-auth.js and meow-models.js import each other, and the Google modules join them).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The providers directory: <config dir>/providers, read on every call.
export const providersDir = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "providers");

// A test base URL is honoured only when it points at this machine; anything else (another host,
// a typo, a non-http scheme) gives the fallback, so a stray variable can never send a token away.
// Every provider's override takes this one rule.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);
export function loopbackOverride(value, fallback) {
  if (typeof value !== "string") return fallback;
  let url;
  try {
    url = new URL(value);
  } catch {
    return fallback;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !LOOPBACK_HOSTS.has(url.hostname)) return fallback;
  return value.replace(/\/+$/, "");
}

// What an auth's token() and refresh() reject with; `failure` is the ProviderFailure the fetch acts on.
export class ProviderAuthError extends Error {
  constructor(failure) {
    super(failure.message);
    this.name = "ProviderAuthError";
    this.failure = failure;
  }
}

// The rename is durable only once its directory is (controller ruling 37): until the filesystem's
// next commit, a crash or power cut could bring back the file the rename replaced, with its spent
// refresh token. A platform or filesystem that refuses a directory fsync is let be; any other
// failure is reported, as the save may not last.
const DIR_FSYNC_REFUSED = new Set(["EINVAL", "EISDIR", "ENOTSUP"]);
export function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (e) {
    if (!DIR_FSYNC_REFUSED.has(e?.code)) throw e;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}
