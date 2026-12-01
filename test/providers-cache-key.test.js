// The provider cache key (controller ruling 26): a salted hash of the session or agent id, so a
// provider never receives the UUID Anthropic gets in telemetry, stable for a given id, under a
// per-install salt kept 0600 in <config dir>/providers/ and made once. Runs in provider-env's
// throwaway config directory.
import { configDir } from "./support/provider-env.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { _resetCacheKeySalt, deriveCacheKey, providerCacheKey, SALT_FILE, saltFilePath } from "../customize/added/src/meow-provider-cache-key.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SESSION = "0b6f8f6e-3c1a-4d2b-9a57-1f2e3d4c5b6a";
const saltFile = path.join(configDir, "providers", SALT_FILE);

let dirs = [];
const freshConfig = () => {
  const dir = fs.mkdtempSync(path.join(configDir, "cfg-"));
  dirs.push(dir);
  return dir;
};
beforeEach(() => _resetCacheKeySalt());
afterEach(() => {
  process.env.CLAUDE_CONFIG_DIR = configDir;
  for (const dir of dirs) {
    try {
      fs.chmodSync(path.join(dir, "providers"), 0o700);
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
  _resetCacheKeySalt();
});

test("the key is a UUID-shaped hash of the id, stable, and never the id", () => {
  const key = providerCacheKey(SESSION);
  expect(key).toMatch(UUID);
  expect(key).not.toBe(SESSION);
  expect(providerCacheKey(SESSION)).toBe(key);
  expect(providerCacheKey("agent-a1b2c3")).not.toBe(key);
  expect(providerCacheKey(undefined)).toBeNull();
  expect(providerCacheKey("")).toBeNull();
});

test("the salt is made once, 0600, in the config dir's providers/, and the key is its HMAC", () => {
  expect(saltFilePath()).toBe(saltFile);
  const key = providerCacheKey(SESSION);
  const salt = fs.readFileSync(saltFile, "utf8").trim();
  expect(salt).toMatch(/^[0-9a-f]{64}$/);
  expect(fs.statSync(saltFile).mode & 0o777).toBe(0o600);
  expect(deriveCacheKey(salt, SESSION)).toBe(key);
  _resetCacheKeySalt(); // a later process reads the same salt
  expect(providerCacheKey(SESSION)).toBe(key);
  expect(fs.readFileSync(saltFile, "utf8").trim()).toBe(salt);
  expect(fs.readdirSync(path.dirname(saltFile)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test("another install's salt gives another key for the same id", () => {
  const here = providerCacheKey(SESSION);
  process.env.CLAUDE_CONFIG_DIR = freshConfig();
  expect(providerCacheKey(SESSION)).not.toBe(here);
  expect(deriveCacheKey("a".repeat(64), SESSION)).not.toBe(deriveCacheKey("b".repeat(64), SESSION));
});

test("processes racing to make the salt all end up with the one that won", async () => {
  const dir = freshConfig();
  const module = path.resolve(import.meta.dir, "../customize/added/src/meow-provider-cache-key.js");
  const script = `const m = await import(${JSON.stringify(module)}); console.log(m.providerCacheKey(${JSON.stringify(SESSION)}));`;
  const runs = Array.from({ length: 6 }, () => Bun.spawn(["bun", "-e", script], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, stdout: "pipe", stderr: "pipe" }));
  const keys = await Promise.all(runs.map((p) => new Response(p.stdout).text().then((t) => t.trim())));
  const salt = fs.readFileSync(path.join(dir, "providers", SALT_FILE), "utf8").trim();
  expect(new Set(keys)).toEqual(new Set([deriveCacheKey(salt, SESSION)]));
}, 30000);

test("with no salt file to be had, the key still hides the id and is stable for the process", () => {
  const dir = freshConfig();
  fs.mkdirSync(path.join(dir, "providers"));
  fs.chmodSync(path.join(dir, "providers"), 0o500);
  process.env.CLAUDE_CONFIG_DIR = dir;
  const key = providerCacheKey(SESSION);
  expect(key).toMatch(UUID);
  expect(key).not.toBe(SESSION);
  expect(providerCacheKey(SESSION)).toBe(key);
  expect(fs.existsSync(path.join(dir, "providers", SALT_FILE))).toBe(false);
});
