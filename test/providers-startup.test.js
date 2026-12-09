import "./support/provider-env.js";
// Patch 82 (provider start-up): right after initializeClientState records whether the session is
// interactive, the provider seam is told (startUpDecided in meow-provider-client.js), so the
// account's model list is refreshed only in an interactive session. The shape tests run on a
// small module of the same shape; the round trip runs on the built tree at MEOWCODE_SRC.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AnchorMissing } from "../tools/fork/lib/patch.js";
import patch from "../customize/patches/82-provider-startup.js";
import { removeTrees, roundTrip, sameCode, treeFrom } from "./support/patch-tree.js";

const FILE = "app/startup/cli-startup.js";
const before = (body = '  Ret(!isNonInteractive);\n  $fi(isNonInteractive);') => `import { hasArg, isNonInteractive as isNonInteractive2 } from "../cli/cli-args.js";
function initializeClientState({
  interactivity
}) {
  let cliArgs = process.argv.slice(2);
  let isNonInteractive = interactivity.kind === "non-interactive" || isNonInteractive2(cliArgs);
  if (isNonInteractive) {
    stopStdinCapture();
  }
${body}
  verifyBridgeChildStartDir();
}
`;
const IMPORT = 'import { startUpDecided } from "../../meow-provider-client.js";';
const LINE = "  startUpDecided(!isNonInteractive); // meowcode: provider-startup decided";

afterAll(() => removeTrees());

test("the line goes right after the record call, with its import; a second apply changes nothing", async () => {
  const tree = treeFrom("", { [FILE]: before() });
  await patch.apply(tree);
  expect(sameCode(tree.read(FILE), `${IMPORT}\n${before(`  Ret(!isNonInteractive);\n${LINE}\n  $fi(isNonInteractive);`)}`)).toBe(true);
  await patch.assert(tree);
  const once = tree.read(FILE);
  await patch.apply(tree);
  expect(tree.read(FILE)).toBe(once);
});

test("the names come from the shape, not from the release", async () => {
  const text = before().replaceAll("isNonInteractive)", "q7)").replaceAll("let isNonInteractive =", "let q7 =").replace("if (isNonInteractive)", "if (q7)").replace("Ret(", "Zx(");
  const tree = treeFrom("", { [FILE]: text });
  await patch.apply(tree);
  expect(tree.read(FILE)).toContain("  Zx(!q7);\n  startUpDecided(!q7); // meowcode: provider-startup decided\n");
});

test("a record call through a local (2.1.337) gets the line after it", async () => {
  const tree = treeFrom("", { [FILE]: before("  let C = !isNonInteractive;\n  Ret(C);\n  $fi(isNonInteractive);") });
  await patch.apply(tree);
  expect(tree.read(FILE)).toContain(`  let C = !isNonInteractive;\n  Ret(C);\n${LINE}\n  $fi(isNonInteractive);\n`);
  await patch.assert(tree);
  const stray = treeFrom("", { [FILE]: before("  let C = !isNonInteractive;\n  $fi(isNonInteractive);\n  Ret(C);") });
  await expect(patch.apply(stray)).rejects.toThrow(/no longer recorded/);
});

test("the assert refuses a tree without the line, and one whose record call moved away", async () => {
  await expect(patch.assert(treeFrom("", { [FILE]: before() }))).rejects.toBeInstanceOf(AnchorMissing);
  const noRecord = treeFrom("", { [FILE]: before("  $fi(isNonInteractive);") });
  await expect(patch.apply(noRecord)).rejects.toThrow(/no longer recorded/);
  await expect(patch.apply(treeFrom("", { [FILE]: before().replace('"non-interactive"', '"headless"') }))).rejects.toBeInstanceOf(AnchorMissing);
});

const SRC = process.env.MEOWCODE_SRC ? path.resolve(process.env.MEOWCODE_SRC) : null;
describe.skipIf(!SRC || !fs.existsSync(`${SRC}/${FILE}`))("on the built tree", () => {
  test("provider start-up round-trips", () => roundTrip(patch, { src: SRC, files: [FILE], patchId: "provider-startup" }), 30000);
});
