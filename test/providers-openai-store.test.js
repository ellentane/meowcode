import "./support/openai-env.js";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { CLIENT, V1_STORE, cleanProviders, configDir, dirLock, seedOpenAI, v2Record } from "./support/openai-env.js";
import {
  STORE_VERSION, activeRecord, ensureHostId, epochSeconds, isSignedIn, migrateStore, providersDir, readStore, tokenFile,
  upgradeStoreFile, writeStore,
} from "../customize/added/src/meow-openai-auth.js";

beforeEach(cleanProviders);
afterEach(cleanProviders);

test("v1 becomes v2: keyed by issued client id, active from active_subject, seconds", () => {
  const { active_subject, ...rest } = V1_STORE;
  expect(migrateStore(V1_STORE)).toEqual({ ...rest, version: 2, active_client_id: "oaiapp_test0001",
    accounts: { oaiapp_test0001: { ...V1_STORE.accounts["user-1"], expires_at: 1795718043 } } });
});
test("two subjects: the active one's client is active; a record without client_id is dropped", () => {
  const a = { ...V1_STORE.accounts["user-1"] }, b = { ...a, subject: "user-2", client_id: "oaiapp_test0002" }, c = { ...a, subject: "user-3", client_id: undefined };
  const s = migrateStore({ ...V1_STORE, active_subject: "user-2", accounts: { "user-1": a, "user-2": b, "user-3": c } });
  expect(Object.keys(s.accounts).sort()).toEqual(["oaiapp_test0001", "oaiapp_test0002"]);
  expect(s.active_client_id).toBe("oaiapp_test0002");
  expect(migrateStore({ ...V1_STORE, active_subject: undefined }).active_client_id).toBeNull();
});
test("one client id under two subjects keeps the active subject's record", () => {
  const a = V1_STORE.accounts["user-1"], b = { ...a, subject: "user-2", access_token: "at-2" };
  const s = migrateStore({ ...V1_STORE, active_subject: "user-2", accounts: { "user-1": a, "user-2": b } });
  expect(s.accounts.oaiapp_test0001.subject).toBe("user-2");
});
test("one client id under two subjects, neither active: the later saved_at wins", () => {
  const a = { ...V1_STORE.accounts["user-1"], saved_at: "2026-11-28T14:55:00.000Z" }, b = { ...a, subject: "user-2", access_token: "at-2", saved_at: "2026-11-29T09:00:00.000Z" };
  for (const accounts of [{ "user-1": a, "user-2": b }, { "user-2": b, "user-1": a }]) {
    const s = migrateStore({ ...V1_STORE, active_subject: "user-9", accounts });
    expect(s.accounts.oaiapp_test0001.subject).toBe("user-2");
    expect(s.active_client_id).toBeNull();
  }
});
test("migration loses nothing it can keep: tokens, registration, pending, host, extra record fields", () => {
  const pending = { client_id: "oaiapp_test0002", state: "s", verifier: "v", created_at: "2026-12-01T10:00:00.000Z" };
  const record = { ...V1_STORE.accounts["user-1"], previous_client_ids: ["oaiapp_old"], future_field: { a: 1 } };
  const s = migrateStore({ ...V1_STORE, pending, stray: "dropped", accounts: { "user-1": record } });
  expect(s.pending).toEqual(pending);
  expect(s.ext_agent_host_id).toBe(V1_STORE.ext_agent_host_id);
  expect(s.host_id_created_at).toBe(V1_STORE.host_id_created_at);
  expect(s.accounts.oaiapp_test0001).toMatchObject({ client_id: "oaiapp_test0001", refresh_token: "rt-1", access_token: "at-1", id_token: "idt-1",
    previous_client_ids: ["oaiapp_old"], future_field: { a: 1 }, login_checks: V1_STORE.accounts["user-1"].login_checks });
  expect(s.stray).toBeUndefined();
  expect(s.active_subject).toBeUndefined();
});
test("migrateStore does not touch its input and is idempotent on v2", () => {
  const copy = JSON.parse(JSON.stringify(V1_STORE));
  const once = migrateStore(V1_STORE);
  expect(V1_STORE).toEqual(copy);
  expect(migrateStore(once)).toEqual(once);
  for (const bad of [null, undefined, 7, "x", [], {}, { version: 3 }, { version: "2" }]) expect(migrateStore(bad)).toBeNull();
  expect(migrateStore({ version: 1 })).toMatchObject({ version: 2, accounts: {}, active_client_id: null, pending: null });
});
test("corrupt, partial and odd token files", () => {                      // Review Focus 3
  fs.mkdirSync(providersDir(), { recursive: true });
  for (const text of ["{not json", "", "[]", '{"version":3,"accounts":{}}', "null"]) { fs.writeFileSync(tokenFile(), text); expect(readStore()).toBeNull(); }
  fs.writeFileSync(tokenFile(), JSON.stringify({ ...migrateStore(V1_STORE), accounts: { oaiapp_test0001: { ...V1_STORE.accounts["user-1"], expires_at: 1795718043000, earliest_refresh_at: "2026-11-26T17:42:51.000Z" } } }));
  expect(activeRecord(readStore())).toMatchObject({ expires_at: 1795718043, earliest_refresh_at: 1795714971 });
  fs.writeFileSync(tokenFile(), JSON.stringify({ version: 2, active_client_id: "oaiapp_x", accounts: null }));
  expect(readStore()).toMatchObject({ version: 2, accounts: {} }); expect(isSignedIn(readStore())).toBe(false);
});
test("readStore reads the live test's v1 layout without writing", () => {
  fs.mkdirSync(providersDir(), { recursive: true }); fs.writeFileSync(tokenFile(), JSON.stringify(V1_STORE));
  expect(readStore()).toEqual(migrateStore(V1_STORE));
  expect(JSON.parse(fs.readFileSync(tokenFile(), "utf8")).version).toBe(1);
  expect(readStore(path.join(providersDir(), "absent.json"))).toBeNull();
  fs.rmSync(tokenFile()); fs.mkdirSync(tokenFile());                      // a directory where the file should be
  expect(readStore()).toBeNull();
});
test("writeStore is atomic and owner-only", () => {
  fs.mkdirSync(providersDir(), { mode: 0o755 }); fs.chmodSync(providersDir(), 0o755);   // an existing, too open directory
  writeStore(migrateStore(V1_STORE));
  expect(fs.statSync(tokenFile()).mode & 0o777).toBe(0o600);
  expect(fs.statSync(providersDir()).mode & 0o777).toBe(0o700);
  expect(fs.readdirSync(providersDir())).toEqual(["openai.json"]);         // no temp file left
  expect(readStore()).toEqual(migrateStore(V1_STORE));
});
test("writeStore creates the directory, replaces the file, and never writes milliseconds", () => {
  const s = migrateStore(V1_STORE);
  writeStore({ ...s, accounts: { [CLIENT]: { ...s.accounts[CLIENT], expires_at: 1795718043000 } } });
  expect(fs.statSync(providersDir()).mode & 0o777).toBe(0o700);
  expect(JSON.parse(fs.readFileSync(tokenFile(), "utf8")).accounts[CLIENT].expires_at).toBe(1795718043);
  writeStore({ ...s, active_client_id: null });
  expect(readStore().active_client_id).toBeNull();
  expect(fs.readdirSync(providersDir())).toEqual(["openai.json"]);
  expect(() => writeStore({ version: 3 })).toThrow();
  expect(readStore().active_client_id).toBeNull();                         // the refused write left the file alone
});
test("writeStore makes a save durable: the file's fsync, the rename, then the directory's fsync (ruling 37)", () => {
  // without the directory's fsync, a crash or power cut soon after a refresh can bring back the spent refresh token
  const realFsync = fs.fsyncSync, realRename = fs.renameSync, events = [];
  const fsync = spyOn(fs, "fsyncSync").mockImplementation((fd) => { events.push(fs.fstatSync(fd).isDirectory() ? `fsync dir ${fd}` : "fsync file"); return realFsync(fd); });
  const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => { events.push(`rename to ${path.basename(to)}`); return realRename(from, to); });
  const opened = spyOn(fs, "openSync");
  try { writeStore(migrateStore(V1_STORE)); } finally { fsync.mockRestore(); rename.mockRestore(); }
  const dirFd = opened.mock.calls.findIndex(([p]) => p === providersDir());
  const fd = opened.mock.results[dirFd]?.value; opened.mockRestore();
  expect(events).toEqual(["fsync file", "rename to openai.json", `fsync dir ${fd}`]);
  expect(readStore().active_client_id).toBe(CLIENT);
});
test("writeStore ignores a directory fsync the platform refuses, and reports any other failure", () => {
  const realFsync = fs.fsyncSync;
  const failDir = (code) => spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error(`${code}: fsync`), { code });
    return realFsync(fd);
  });
  for (const code of ["EINVAL", "EISDIR"]) {
    cleanProviders(); const spy = failDir(code);
    try { expect(() => writeStore(migrateStore(V1_STORE))).not.toThrow(); } finally { spy.mockRestore(); }
    expect(readStore().active_client_id).toBe(CLIENT);
  }
  const spy = failDir("EIO");
  try { expect(() => writeStore(migrateStore(V1_STORE))).toThrow("EIO"); } finally { spy.mockRestore(); }
});
test("upgradeStoreFile rewrites v1 once", async () => {
  fs.mkdirSync(providersDir(), { recursive: true }); fs.writeFileSync(tokenFile(), JSON.stringify(V1_STORE));
  expect(await upgradeStoreFile({ lock: dirLock })).toBe("upgraded");
  expect(JSON.parse(fs.readFileSync(tokenFile(), "utf8")).version).toBe(2);
  expect(await upgradeStoreFile({ lock: dirLock })).toBe("current");
  fs.writeFileSync(tokenFile(), "{not json"); expect(await upgradeStoreFile({ lock: dirLock })).toBe("unreadable");
  expect(fs.readFileSync(tokenFile(), "utf8")).toBe("{not json");          // unreadable is never written
  fs.rmSync(tokenFile()); expect(await upgradeStoreFile({ lock: dirLock })).toBe("absent");
});
test("upgradeStoreFile keeps every token, locks only for v1 and re-reads under the lock", async () => {
  fs.mkdirSync(providersDir(), { recursive: true }); fs.writeFileSync(tokenFile(), JSON.stringify(V1_STORE));
  const seen = [];
  expect(await upgradeStoreFile({ lock: async (f) => { seen.push(f); fs.writeFileSync(f, JSON.stringify(migrateStore({ ...V1_STORE, accounts: { "user-1": { ...V1_STORE.accounts["user-1"], refresh_token: "rt-rotated" } } }))); return () => {}; } })).toBe("current");
  expect(seen).toEqual([tokenFile()]);
  expect(readStore().accounts[CLIENT].refresh_token).toBe("rt-rotated");   // another process upgraded it meanwhile: not overwritten
  seen.length = 0;
  expect(await upgradeStoreFile({ lock: async (f) => { seen.push(f); return () => {}; } })).toBe("current");
  expect(seen).toEqual([]);                                                // v2 on disk: no lock taken
  fs.writeFileSync(tokenFile(), JSON.stringify(V1_STORE));
  expect(await upgradeStoreFile({ lock: dirLock })).toBe("upgraded");
  expect(readStore()).toEqual(migrateStore(V1_STORE));
  expect(readStore().accounts[CLIENT]).toMatchObject({ refresh_token: "rt-1", access_token: "at-1", id_token: "idt-1", client_id: CLIENT });
  expect(fs.readdirSync(providersDir())).toEqual(["openai.json"]);         // lock released, no temp file
});
test("isSignedIn", () => {
  expect(STORE_VERSION).toBe(2);
  const s = migrateStore(V1_STORE);
  expect(isSignedIn(s)).toBe(true);
  expect(isSignedIn({ ...s, active_client_id: null })).toBe(false);
  expect(isSignedIn({ ...s, accounts: { oaiapp_test0001: { ...s.accounts.oaiapp_test0001, refresh_token: null } } })).toBe(false);
  expect(isSignedIn({ ...s, accounts: { oaiapp_test0001: { ...s.accounts.oaiapp_test0001, plan_usage_enabled: false } } })).toBe(false);
  expect(isSignedIn(null)).toBe(false);
});
test("ensureHostId makes one and keeps it", () => {
  const s = ensureHostId(null, { now: () => Date.parse("2026-12-01T10:00:00Z"), uuid: () => "11111111-2222-4333-8444-555555555555" });
  expect(s).toMatchObject({ version: 2, ext_agent_host_id: "urn:uuid:11111111-2222-4333-8444-555555555555", host_id_created_at: "2026-12-01T10:00:00.000Z", active_client_id: null, pending: null, accounts: {} });
  expect(ensureHostId(s, { now: () => 0, uuid: () => "x" }).ext_agent_host_id).toBe(s.ext_agent_host_id);
  const withAccounts = migrateStore({ ...V1_STORE, ext_agent_host_id: undefined, host_id_created_at: undefined });
  expect(ensureHostId(withAccounts, { now: () => 0, uuid: () => "x" })).toMatchObject({ ext_agent_host_id: "urn:uuid:x", accounts: withAccounts.accounts, active_client_id: CLIENT });
});
test("epochSeconds", () => {
  expect(epochSeconds(1795718043000)).toBe(1795718043); expect(epochSeconds(1795718043)).toBe(1795718043);
  expect(epochSeconds("2026-12-01T00:00:00Z")).toBe(1796083200); for (const v of [null, "x", NaN, {}]) expect(epochSeconds(v)).toBeNull();
  expect(epochSeconds(1795718043999)).toBe(1795718043);
  for (const v of [undefined, Infinity, true, [], "2026", "1795718043"]) expect(epochSeconds(v)).toBeNull();
});
test("seedOpenAI writes a v2 file the store reads, in the temp config dir only", () => {
  seedOpenAI(configDir, { expiresAt: 4102444800 });
  expect(tokenFile().startsWith(configDir)).toBe(true);
  const s = readStore();
  expect(isSignedIn(s)).toBe(true);
  expect(activeRecord(s)).toMatchObject({ client_id: CLIENT, subject: "user-1", email: "test@example.com", access_token: "at-1", refresh_token: "rt-1", expires_at: 4102444800 });
  expect(fs.statSync(tokenFile()).mode & 0o777).toBe(0o600);
  seedOpenAI(configDir, { signedIn: false });
  const out = readStore();
  expect(isSignedIn(out)).toBe(false);
  expect(activeRecord(out)).toMatchObject({ client_id: CLIENT, refresh_token: null, access_token: null });
  expect(v2Record().client_id).toBe(CLIENT);
});
test("dirLock excludes a second holder, makes no parents, and releases", async () => {
  fs.mkdirSync(providersDir(), { recursive: true });
  const release = await dirLock(tokenFile());
  expect(fs.existsSync(`${tokenFile()}.lock`)).toBe(true);
  release();
  expect(fs.existsSync(`${tokenFile()}.lock`)).toBe(false);
  fs.rmSync(providersDir(), { recursive: true });
  await expect(dirLock(tokenFile())).rejects.toThrow();
});
