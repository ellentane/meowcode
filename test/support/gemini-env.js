import "./provider-env.js";
// The first import of every test that touches the Google provider: it builds on provider-env.js
// (a throwaway CLAUDE_CONFIG_DIR and the fake provider on, which keeps the auth's default programs
// off the real secret-tool and agy) and refuses to go on unless that directory really is a temp
// one. No test reads the owner's real keyring item, agy login or config directory.
import fs from "node:fs";
import path from "node:path";
import { googleListedRows, writeGoogleList } from "../../customize/added/src/meow-gemini-models.js";
import { geminiReply } from "./fake-provider.js";
import { configDir } from "./provider-env.js";
import { underTemp } from "./temp-dir.js";

if (!process.env.CLAUDE_CONFIG_DIR || !underTemp(process.env.CLAUDE_CONFIG_DIR)) throw new Error("gemini-env: CLAUDE_CONFIG_DIR is not a temp dir");

export { configDir, geminiReply };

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

// ---- the binary's Google home (test/providers-gemini-e2e.test.js) --------------------------------

// The access token the fake secret-tool hands out: a placeholder, never a real one.
export const GEMINI_TOKEN = "gg-fake-access";
// The token the fake agy stores when it moves the login (geminiHome's agyMoves).
export const GEMINI_TOKEN_MOVED = "gg-fake-access-moved";

// Whether a recorded google-face request is a generation (not loadCodeAssist and the like).
export const isGenerate = (q) => String(q?.path ?? "").endsWith(":streamGenerateContent");

const KEYRING_MODES = new Set(["ok", "missing", "locked", "junk"]);
const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

// A freshHome (run-meowcode.js) made ready for Gemini: the link record and the list cache (written
// `listFetchedAgoMs` ago) in its config dir, and fake `secret-tool` and `agy` programs in a temp dir
// under the case's root, so home.cleanup() reaps them. Each program first appends its name and
// arguments as one line to a calls log beside it. secret-tool prints a keyring item holding
// GEMINI_TOKEN that expires `expiresInMs` after this call (`ok`), exits 1 silently (`missing`),
// exits 1 naming a locked object (`locked`) or prints `not json` (`junk`); agy exits 0, and with
// `agyMoves` it first stores GEMINI_TOKEN_MOVED with an expiry an hour later than the first one, as
// a real `agy models` refresh does (without it, agy moves nothing). `env`
// points the binary at them and at the fake's google face, and gives the temp HOME a TMPDIR of
// its own under the root.
export async function geminiHome(home, fake, { keyring = "ok", expiresInMs = 3600e3, listFetchedAgoMs = 0, agyMoves = false } = {}) {
  if (!underTemp(home.root) || !underTemp(home.configDir)) throw new Error(`gemini-env: geminiHome refuses ${home.root}: not under the temp dir`);
  if (!KEYRING_MODES.has(keyring)) throw new Error(`gemini-env: unknown keyring mode ${keyring}`);
  seedGoogle(home.configDir, { fetchedAt: Date.now() - listFetchedAgoMs });
  const bin = fs.mkdtempSync(path.join(home.root, "gemini-bin-"));
  const tmp = path.join(home.root, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  const log = path.join(bin, "calls.log");
  const item = path.join(bin, "keyring-item.json");
  const login = (accessToken, inMs) => JSON.stringify({
    token: { access_token: accessToken, token_type: "Bearer", refresh_token: "gg-fake-refresh", expiry: new Date(Date.now() + inMs).toISOString(), expires_in: Math.round(inMs / 1000) },
    auth_method: "consumer", id_token_email: LINK.email,
  });
  fs.writeFileSync(item, login(GEMINI_TOKEN, expiresInMs), { mode: 0o600 });
  const moved = path.join(bin, "keyring-item-moved.json");
  if (agyMoves) fs.writeFileSync(moved, login(GEMINI_TOKEN_MOVED, expiresInMs + 3600e3), { mode: 0o600 });
  const record = (name) => `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> ${quote(log)}\n`;
  const answer = {
    ok: `cat ${quote(item)}\n`,
    missing: "exit 1\n",
    locked: "echo 'secret-tool: Cannot get secret of a locked object' >&2\nexit 1\n",
    junk: "echo 'not json'\n",
  }[keyring];
  const secretTool = path.join(bin, "secret-tool"), agy = path.join(bin, "agy");
  fs.writeFileSync(secretTool, record("secret-tool") + answer, { mode: 0o755 });
  fs.writeFileSync(agy, `${record("agy")}${agyMoves ? `cp ${quote(moved)} ${quote(item)}\n` : ""}exit 0\n`, { mode: 0o755 });
  return {
    env: { MEOWCODE_SECRET_TOOL: secretTool, MEOWCODE_AGY: agy, MEOWCODE_GEMINI_BASE_URL: `${fake.url}/google`, TMPDIR: tmp },
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
  };
}
