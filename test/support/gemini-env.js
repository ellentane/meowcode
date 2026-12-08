import "./provider-env.js";
// The first import of every test that touches the Google provider: it builds on provider-env.js
// (a throwaway CLAUDE_CONFIG_DIR and the fake provider on, which keeps the auth's default programs
// off the real secret-tool and agy) and refuses to go on unless that directory really is a temp
// one. No test reads the owner's real keyring item, agy login or config directory.
import fs from "node:fs";
import path from "node:path";
import { googleListedRows, writeGoogleList } from "../../customize/added/src/meow-gemini-models.js";
import { configDir } from "./provider-env.js";
import { underTemp } from "./temp-dir.js";

if (!process.env.CLAUDE_CONFIG_DIR || !underTemp(process.env.CLAUDE_CONFIG_DIR)) throw new Error("gemini-env: CLAUDE_CONFIG_DIR is not a temp dir");

export { configDir };

// A link record with placeholder values (spec section 9): no token, no real account.
export const LINK = {
  version: 1, source: "agy-keyring", email: "owner@example.test", project: "proj-test", tier: "Google AI Pro",
  linkedAt: "2026-12-01T09:00:00.000Z", noticeShownAt: "2026-12-01T09:00:00.000Z",
};

// A recorded Gemini fixture (test/fixtures/providers/gemini), parsed.
const FIXTURES = path.join(import.meta.dir, "..", "fixtures", "providers", "gemini");
export const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), "utf8"));

// The registry's rows for the recorded model list: gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen.
export const GOOGLE_ROWS = Object.freeze(googleListedRows(fixture("fetchAvailableModels.json")));

// Writes the link record (when `linked`) and the list cache (`rows`, written at `fetchedAt` epoch
// ms; `rows: null` writes none) under `dir`, which must be a temp dir.
export function seedGoogle(dir, { linked = true, rows = GOOGLE_ROWS, fetchedAt = Date.now() } = {}) {
  if (!underTemp(dir)) throw new Error(`gemini-env: seedGoogle refuses ${dir}: not under the temp dir`);
  const providers = path.join(dir, "providers");
  fs.mkdirSync(providers, { recursive: true, mode: 0o700 });
  if (linked) fs.writeFileSync(path.join(providers, "google.json"), `${JSON.stringify(LINK, null, 2)}\n`, { mode: 0o600 });
  if (rows !== null) writeGoogleList(rows, fetchedAt, { file: path.join(providers, "models-google.json") });
}
