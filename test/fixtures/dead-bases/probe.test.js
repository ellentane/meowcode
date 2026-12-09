// Run last in one `bun test` process by providers-isolation.test.js, after the files that delete a
// provider base in their own hooks (final review m4, ruling 135): every base must lead to a loopback
// port when this file loads and when its test runs, never to a real provider host. In a full suite
// run it holds as well.
import { expect, test } from "bun:test";
import { PROVIDER_BASES } from "../../support/temp-dir.js";

const LOOPBACK = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/;
const atLoad = PROVIDER_BASES.map((key) => [key, process.env[key] ?? null]);
const loopback = (pairs) => pairs.filter(([, value]) => !LOOPBACK.test(value ?? ""));

test("dead-bases probe: every provider base leads to a loopback port", () => {
  expect(loopback(atLoad)).toEqual([]);
  expect(loopback(PROVIDER_BASES.map((key) => [key, process.env[key] ?? null]))).toEqual([]);
});
