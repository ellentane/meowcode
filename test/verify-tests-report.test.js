// verify's tests check (tools/fork/stages/verify.js testsReport): a failed suite run names its
// failing tests, from bun's `(fail) <name>` lines, and gives the totals.
import { expect, test } from "bun:test";
import { testsReport } from "../tools/fork/stages/verify.js";

// What `bun test --parallel` printed for two files with failures (stdout then stderr), with the
// summary's repeat of the failing lines bun prints after the totals.
const OUT = `bun test v1.4.3-canary.1 (3f1765a6d) 2x PARALLEL

test/a.test.js:
(pass) passes [0.10ms]
error: expect(received).toBe(expected)

Expected: 2
Received: 1

(fail) group > fails here [0.46ms]

test/b.test.js:
(fail) b fails [0.16ms]
(fail) a slow one [1.20s]

2 tests failed:
(fail) group > fails here [0.46ms]
(fail) b fails [0.16ms]

 1 pass
 3 fail
 3 expect() calls
Ran 4 tests across 2 files. [46.00ms]`;

test("the failing tests by name, once each, and the totals", () => {
  expect(testsReport(OUT)).toEqual({
    failing: ["group > fails here", "b fails", "a slow one"],
    more: 0,
    totals: "1 pass | 3 fail | 3 expect() calls | Ran 4 tests across 2 files. [46.00ms]",
  });
});

test("at most `max` names, then how many more; colour codes are no part of a name", () => {
  const many = Array.from({ length: 25 }, (_, i) => `\x1b[31m(fail)\x1b[0m t${i} [1.00ms]`).join("\n");
  const r = testsReport(`${many}\n 25 fail\nRan 25 tests across 1 file.`);
  expect(r.failing).toEqual(Array.from({ length: 20 }, (_, i) => `t${i}`));
  expect(r.more).toBe(5);
  expect(r.totals).toBe("25 fail | Ran 25 tests across 1 file.");
});

test("output with no totals (a crash) falls back to its last lines", () => {
  expect(testsReport("one\n\ntwo\nthree\nfour\n")).toEqual({ failing: [], more: 0, totals: "two | three | four" });
});
