import "./provider-env.js";
// The first import of every test that touches the Google provider: it builds on provider-env.js
// (a throwaway CLAUDE_CONFIG_DIR and the fake provider on, which keeps the auth's default programs
// off the real secret-tool and agy) and refuses to go on unless that directory really is a temp
// one. No test reads the owner's real keyring item, agy login or config directory.
import { configDir } from "./provider-env.js";
import { underTemp } from "./temp-dir.js";

if (!process.env.CLAUDE_CONFIG_DIR || !underTemp(process.env.CLAUDE_CONFIG_DIR)) throw new Error("gemini-env: CLAUDE_CONFIG_DIR is not a temp dir");

export { configDir };

// A link record with placeholder values (spec section 9): no token, no real account.
export const LINK = {
  version: 1, source: "agy-keyring", email: "owner@example.test", project: "proj-test", tier: "Google AI Pro",
  linkedAt: "2026-12-01T09:00:00.000Z", noticeShownAt: "2026-12-01T09:00:00.000Z",
};
