// The build pipeline's own guards (final review of Plan 1a): a verified build is verified again
// when only the tests changed (I2), verify's suite runs in a clean environment (m2), and the
// customize child ends when its parent does (m4).
import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SUITE_INPUTS, reuseDecision, suiteHash } from "../tools/fork/lib/suite.js";
import { customizeArgv } from "../tools/fork/stages/customize.js";
import { suiteEnv } from "../tools/fork/stages/verify.js";

const CUSTOMIZE = path.resolve(import.meta.dir, "../tools/fork/stages/customize.js");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-fork-pipeline-"));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("reuse: a build id is reused only while the suite it passed is the suite now", () => {
  const tests = "aaaa";
  expect(reuseDecision({ verified: undefined, artifacts: true, tests })).toBe("build");
  expect(reuseDecision({ verified: { at: "t", tests }, artifacts: false, tests })).toBe("build");
  expect(reuseDecision({ verified: { at: "t", tests }, artifacts: true, tests })).toBe("none");
  expect(reuseDecision({ verified: { at: "t", tests: "bbbb" }, artifacts: true, tests })).toBe("tests"); // a test-only change
  expect(reuseDecision({ verified: "2026-11-30T10:00:00.000Z", artifacts: true, tests })).toBe("tests"); // before suites were recorded
  expect(reuseDecision({ verified: { at: "t" }, artifacts: true, tests })).toBe("tests");
});

test("the suite hash follows the test files and the suite's other inputs, nothing else", () => {
  const root = path.join(temp, "repo");
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  write("test/a.test.js", "a");
  write("test/fixtures/f.json", "{}");
  write("scripts/pty-harness.py", "py");
  write("customize/patches/1.js", "p");
  const h0 = suiteHash(root);
  expect(suiteHash(root)).toBe(h0);
  write("customize/patches/1.js", "p2"); // the build id covers this
  write("test/node_modules/x.js", "x");
  expect(suiteHash(root)).toBe(h0);
  write("test/a.test.js", "a2");
  const h1 = suiteHash(root);
  expect(h1).not.toBe(h0);
  write("test/fixtures/f.json", "[]");
  expect(suiteHash(root)).not.toBe(h1);
  const h2 = suiteHash(root);
  write("scripts/pty-harness.py", "py2");
  expect(suiteHash(root)).not.toBe(h2);
  const h3 = suiteHash(root);
  fs.renameSync(path.join(root, "test/a.test.js"), path.join(root, "test/b.test.js"));
  expect(suiteHash(root)).not.toBe(h3);
  expect(SUITE_INPUTS).toEqual(expect.arrayContaining(["test", "scripts"]));
});

test("the suite's environment keeps what it needs and none of the session it ran from", () => {
  const session = {
    PATH: "/usr/bin", HOME: "/home/u", USER: "u", LANG: "C.UTF-8", XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CONFIG_DIR: "/home/u/.claude", ANTHROPIC_API_KEY: "k",
    MEOWCODE_FAKE_PROVIDER: "http://x", API_TIMEOUT_MS: "5", KITTY_WINDOW_ID: "3", TERM_PROGRAM: "kitty", MEOWCODE_FORK_STORE: "/s",
  };
  const env = suiteEnv(session, { TMPDIR: "/tmp/v", MEOWCODE_SRC: "/t", MEOWCODE_BIN: "/b" });
  try {
    // a config dir of its own, fresh under the OS temp dir and nowhere under HOME (the real one
    // is ~/.claude, which every config-dir fallback in a test would otherwise resolve to)
    const config = env.CLAUDE_CONFIG_DIR;
    expect(config).not.toBe(session.CLAUDE_CONFIG_DIR);
    expect(path.dirname(config)).toBe(os.tmpdir());
    expect(path.relative(session.HOME, config).startsWith("..")).toBe(true);
    expect(path.relative(os.homedir(), config).startsWith("..")).toBe(true);
    expect(fs.readdirSync(config)).toEqual([]);
    const another = suiteEnv(session, {}).CLAUDE_CONFIG_DIR; // a fresh one for each run
    fs.rmSync(another, { recursive: true, force: true });
    expect(another).not.toBe(config);
    expect({ ...env, CLAUDE_CONFIG_DIR: undefined }).toEqual({
      PATH: "/usr/bin", HOME: "/home/u", USER: "u", LANG: "C.UTF-8", XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      MEOWCODE_FORK_STORE: "/s", TMPDIR: "/tmp/v", MEOWCODE_SRC: "/t", MEOWCODE_BIN: "/b", CLAUDE_CONFIG_DIR: undefined,
    });
  } finally {
    fs.rmSync(env.CLAUDE_CONFIG_DIR, { recursive: true, force: true });
  }
  // a config dir the caller names is used as given and nothing is made
  expect(suiteEnv(session, { CLAUDE_CONFIG_DIR: "/c" }).CLAUDE_CONFIG_DIR).toBe("/c");
});

test("a process watching its parent exits when the parent is killed alone", async () => {
  const child = `const { exitWithParent } = await import(${JSON.stringify(CUSTOMIZE)}); exitWithParent(process.ppid, { everyMs: 50 }); setInterval(() => {}, 1000);`;
  const parent = `const c = Bun.spawn(["bun", "-e", ${JSON.stringify(child)}], { stdio: ["ignore", "ignore", "inherit"] }); console.log(c.pid); setInterval(() => {}, 1000);`;
  const p = Bun.spawn(["bun", "-e", parent], { stdout: "pipe", stderr: "inherit" });
  const reader = p.stdout.getReader();
  const { value } = await reader.read();
  const pid = Number(new TextDecoder().decode(value).trim());
  expect(pid).toBeGreaterThan(0);
  await Bun.sleep(300);
  expect(alive(pid)).toBe(true);
  p.kill("SIGKILL");
  await p.exited;
  for (let i = 0; i < 40 && alive(pid); i++) await Bun.sleep(50);
  const left = alive(pid);
  if (left) process.kill(pid, "SIGKILL");
  expect(left).toBe(false);
}, 20000);

test("a customize child whose parent is gone exits before it touches the tree", async () => {
  const out = path.join(temp, "orphan", "work", "src"), result = path.join(temp, "orphan", "result.json");
  const parent = Bun.spawn(["sleep", "30"]); // a pid that is not this child's parent, as after a kill
  try {
    const child = Bun.spawn(["bun", CUSTOMIZE, path.join(temp, "no-such-tree"), out, "--result", result], {
      env: { ...process.env, MEOWCODE_FORK_PARENT: String(parent.pid) }, stdout: "ignore", stderr: "pipe",
    });
    expect(await child.exited).toBe(1);
    expect(fs.existsSync(path.dirname(out))).toBe(false);
    expect(fs.existsSync(result)).toBe(false);
  } finally {
    parent.kill();
  }
}, 20000);

// A `bun` on PATH that is a shell script which does not exec the real one (a version manager's
// shim) sits between this process and the child it starts as "bun": the child's parent is that
// shell, so the parent check would end every customize child at once.
test("the customize child runs on this process's own bun, so a non-exec bun shim can't become its parent", async () => {
  const argv = customizeArgv("/n", "/o", "/r");
  expect(argv[0]).toBe(process.execPath);
  expect(argv.slice(1)).toEqual([CUSTOMIZE, "/n", "/o", "--result", "/r"]);
  const shims = fs.mkdtempSync(path.join(temp, "shim-"));
  fs.writeFileSync(path.join(shims, "bun"), `#!/bin/sh\n${process.execPath} "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${shims}:${process.env.PATH}` };
  const parentOf = async (cmd) => {
    const p = Bun.spawn([...cmd, "-e", "console.log(process.ppid)"], { stdout: "pipe", stderr: "inherit", env });
    return Number((await new Response(p.stdout).text()).trim());
  };
  expect(await parentOf(["bun"])).not.toBe(process.pid); // what the shim does to a child started as "bun"
  expect(await parentOf([argv[0]])).toBe(process.pid);
});
