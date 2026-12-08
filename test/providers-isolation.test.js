// The guard that keeps every test away from the owner's real config directory (which holds a
// live ChatGPT sign-in): the first import of a provider test is the temp-config helper, the run's
// config dir is a temp dir, cleanProviders refuses anything else, and no added module reaches
// for ~/.claude without first asking CLAUDE_CONFIG_DIR.
import { cleanProviders } from "./support/openai-env.js";
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { baseEnv } from "./support/run-meowcode.js";

const TEST_DIR = new URL(".", import.meta.url).pathname;
const SRC_DIR = path.join(TEST_DIR, "..", "customize", "added", "src");

const PROVIDER_WORDS = /openai-env|meow-router-session|fake-openai|seedOpenAI|meow-openai-|meow-models|meow-provider-|meow-cache-monitor|meow-subagent-guide|meow-subagent-footer|providersDir|tokenFile|meow-gemini-|gemini-env|seedGoogle/;
test("every test that touches providers imports the temp-config helper first", () => {
  const bad = [];
  for (const f of fs.readdirSync(TEST_DIR).filter((n) => n.endsWith(".test.js"))) {
    const text = fs.readFileSync(path.join(TEST_DIR, f), "utf8");
    if (!PROVIDER_WORDS.test(text)) continue;
    const first = /^import [^\n]*;$/m.exec(text)?.[0] ?? "";
    if (!/^import (?:[^;]* from )?"\.\/support\/(?:provider|openai|gemini)-env\.js";$/.test(first)) bad.push(f);
  }
  expect(bad).toEqual([]);
});
test("this run's config dir is a temp dir", () => {
  expect(fs.realpathSync(process.env.CLAUDE_CONFIG_DIR).startsWith(fs.realpathSync(os.tmpdir()) + path.sep)).toBe(true);
});
test("cleanProviders refuses a config dir outside the temp dir", async () => {
  const saved = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = path.join(os.homedir(), ".claude-not-a-temp-dir");
  try { expect(() => cleanProviders()).toThrow(/not .*temp/); } finally { process.env.CLAUDE_CONFIG_DIR = saved; }
});

// The keyring guard (controller ruling I4): every test process carries the test mark, which keeps
// the Google auth's default programs off the real secret-tool and agy, and a binary run gets a
// session bus address that leads nowhere, so nothing it starts reaches the keyring over D-Bus.
test("this run carries the test mark", () => {
  expect(process.env.MEOWCODE_TEST).toBe("1");
});
test("a binary run carries the test mark and reaches no session bus unless the caller passes one", () => {
  const saved = process.env.DBUS_SESSION_BUS_ADDRESS; process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
  try {
    expect(baseEnv(process.env.CLAUDE_CONFIG_DIR).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/nonexistent");
    // the test mark rides along as a second layer: the binary's Google auth then resolves no real program
    expect(Object.entries(baseEnv(process.env.CLAUDE_CONFIG_DIR)).filter(([k]) => k.startsWith("MEOWCODE_"))).toEqual([["MEOWCODE_CAT", "off"], ["MEOWCODE_TEST", "1"]]);
  } finally {
    if (saved === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = saved;
  }
});

// A hardcoded ~/.claude in an added module is the real config directory whatever the test sets
// (a log written under it was one). The one allowed form names CLAUDE_CONFIG_DIR within two lines
// of the literal, as the fallback of that lookup.
const REAL_DIR_ALLOWED = new Set([
]);
const sourceFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? sourceFiles(path.join(dir, e.name)) : e.name.endsWith(".js") ? [path.join(dir, e.name)] : []);
function hardcodedConfigDirs(text) {
  const lines = text.split("\n"), found = [];
  lines.forEach((line, i) => {
    if (/^\s*(\/\/|\*)/.test(line) || !/["'`]\.claude(["'`/])/.test(line)) return;
    if (!lines.slice(Math.max(0, i - 2), i + 3).some((l) => l.includes("CLAUDE_CONFIG_DIR"))) found.push(`${i + 1}: ${line.trim()}`);
  });
  return found;
}
test("no added module hardcodes ~/.claude without CLAUDE_CONFIG_DIR", () => {
  const bad = {};
  for (const f of sourceFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, f).split(path.sep).join("/");
    if (REAL_DIR_ALLOWED.has(rel)) continue;
    const found = hardcodedConfigDirs(fs.readFileSync(f, "utf8"));
    if (found.length) bad[rel] = found;
  }
  expect(bad).toEqual({});
});
test("the hardcoded-path scan sees the form it exists for", () => {
  expect(hardcodedConfigDirs('export const p = () => path.join(os.homedir(), ".claude", "x");')).toHaveLength(1);
  expect(hardcodedConfigDirs('const d = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");')).toEqual([]);
  expect(hardcodedConfigDirs('const up = () => path.join(home(), ".claude");\nconst d = () => process.env.CLAUDE_CONFIG_DIR || up();')).toEqual([]);
  expect(hardcodedConfigDirs("// the default is ~/.claude\nconst x = 1;")).toEqual([]);
});
