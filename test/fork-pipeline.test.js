// The build pipeline's own guards (final review of Plan 1a): a verified build is verified again
// when only the tests changed (I2).
import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SUITE_INPUTS, reuseDecision, suiteHash } from "../tools/fork/lib/suite.js";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-fork-pipeline-"));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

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

