// The provider modules' shared leaf: what more than one provider's auth needs at load time. It
// imports only node built-ins, none of this repo's modules, so a class that extends
// ProviderAuthError never meets an uninitialised binding, whichever provider module loads first
// (meow-openai-auth.js and meow-models.js import each other, and the Google modules join them).
import os from "node:os";
import path from "node:path";

// The providers directory: <config dir>/providers, read on every call.
export const providersDir = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "providers");

// What an auth's token() and refresh() reject with; `failure` is the ProviderFailure the fetch acts on.
export class ProviderAuthError extends Error {
  constructor(failure) {
    super(failure.message);
    this.name = "ProviderAuthError";
    this.failure = failure;
  }
}
