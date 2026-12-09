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
import { DEAD_BASE as SHARED_DEAD_BASE, PROVIDER_BASES } from "./support/temp-dir.js";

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
    expect(Object.entries(baseEnv(process.env.CLAUDE_CONFIG_DIR)).filter(([k]) => k.startsWith("MEOWCODE_"))).toEqual([["MEOWCODE_CAT", "off"], ["MEOWCODE_TEST", "1"], ...DEAD_BASES]);
  } finally {
    if (saved === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = saved;
  }
});

// Final review minor 4: every provider base a test could forget to set leads nowhere. The preload
// defaults each override to a dead loopback port (the loopback rule honours it), so a test process
// that sends without its own fake reaches no real provider host; a binary run gets the same from
// baseEnv. A caller still overrides it, and a value already set is kept.
const DEAD_BASE = "http://127.0.0.1:9";
const BASE_KEYS = ["MEOWCODE_GEMINI_BASE_URL", "MEOWCODE_OPENAI_API_BASE", "MEOWCODE_OPENAI_AUTH_BASE"];
test("the dead bases name every provider base override", () => {
  expect(PROVIDER_BASES).toEqual(BASE_KEYS); expect(SHARED_DEAD_BASE).toBe(DEAD_BASE);
});
const DEAD_BASES = BASE_KEYS.map((key) => [key, DEAD_BASE]);
test("the preload leaves every provider base on a dead loopback port", async () => {
  // read in a fresh process: a test file here may have changed this one's
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !BASE_KEYS.includes(k)));
  const proc = Bun.spawn([process.execPath, "--preload", path.join(TEST_DIR, "support", "preload.js"), "-e", `console.log(JSON.stringify(${JSON.stringify(BASE_KEYS)}.map((k) => [k, process.env[k]])))`], { env, stdout: "pipe", stderr: "pipe" });
  const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(JSON.parse(out)).toEqual(DEAD_BASES);
  const { geminiBaseUrl } = await import("../customize/added/src/meow-gemini-api.js");
  const { apiBase } = await import("../customize/added/src/meow-openai-wire.js");
  const { authBase } = await import("../customize/added/src/meow-openai-auth.js");
  const saved = Object.fromEntries(BASE_KEYS.map((k) => [k, process.env[k]]));
  try {
    for (const [k, v] of DEAD_BASES) process.env[k] = v;
    expect([geminiBaseUrl(), apiBase(), authBase()]).toEqual([DEAD_BASE, DEAD_BASE, DEAD_BASE]);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
test("the preload keeps a base already set", async () => {
  const env = { ...process.env, MEOWCODE_GEMINI_BASE_URL: "http://127.0.0.1:4555/google" };
  const proc = Bun.spawn([process.execPath, "--preload", path.join(TEST_DIR, "support", "preload.js"), "-e", "console.log(process.env.MEOWCODE_GEMINI_BASE_URL)"], { env, stdout: "pipe", stderr: "pipe" });
  const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(out.trim()).toBe("http://127.0.0.1:4555/google");
});
// Ruling 135 (m4): two files delete the bases in their own beforeEach to test the defaults. The
// preload's global hooks put the dead bases back around every test, so a file that runs after them
// in the same process still finds them (the probe checks at load and in its test).
// the two model files import the built tree, so the run needs one
test.skipIf(!process.env.MEOWCODE_SRC)("the dead bases survive files that delete them, in one bun test process", async () => {
  const files = ["test/providers-gemini-models.test.js", "test/providers-openai-models.test.js", "test/fixtures/dead-bases/probe.test.js"];
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !BASE_KEYS.includes(k)));
  const proc = Bun.spawn([process.execPath, "test", ...files.map((f) => `./${f}`)], { cwd: path.join(TEST_DIR, ".."), env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const log = out + err;
  // the probe ran after both files, and passed
  const at = (name) => log.indexOf(name);
  expect(at("dead-bases/probe.test.js"), log.slice(-2000)).toBeGreaterThan(Math.max(at("providers-gemini-models.test.js"), at("providers-openai-models.test.js")));
  expect(log).toContain("(pass) dead-bases probe: every provider base leads to a loopback port");
  expect(code, log.slice(-2000)).toBe(0);
}, 120000);
test("a binary run's provider bases lead nowhere unless the caller passes its own", () => {
  const saved = process.env.MEOWCODE_GEMINI_BASE_URL; process.env.MEOWCODE_GEMINI_BASE_URL = "http://127.0.0.1:4555/google";
  try {
    const env = baseEnv(process.env.CLAUDE_CONFIG_DIR);
    for (const [k, v] of DEAD_BASES) expect(env[k], k).toBe(v);                // the shell's value is dropped with every MEOWCODE_ variable
  } finally {
    if (saved === undefined) delete process.env.MEOWCODE_GEMINI_BASE_URL; else process.env.MEOWCODE_GEMINI_BASE_URL = saved;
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
