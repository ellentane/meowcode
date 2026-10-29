// Patch 69, which mounts the cat (meow-pet/cat-mount.js) with the live status rows. The patch runs
// on a fixture in upstream's 2.1.312 shape.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTree, AnchorMissing } from "../tools/fork/lib/patch.js";
import patch from "../customize/patches/69-cat-mount.js";

const SESSION = `import { jsx, jsxs } from "../../vendor/react/jsx-runtime.js";
function LiveStatusRow(props) {
  let {
    turn,
    liveStateRowMounted
  } = props;
  let spinnerRow;
  if ($[27] !== liveStateRowMounted) {
    spinnerRow = showSpinner && !liveStateRowMounted && !remoteBootstrapLive && jsx(Spinner2, {});
  }
  let liveStatusRows;
  if ($[52] !== retryBannerRow || $[57] !== connectionStatusRow) {
    liveStatusRows = jsxs(Fragment, {
      children: [retryBannerRow, queuedStepsRow, replyChannelStatusRow, spinnerRow, syncPendingRow, connectionStatusRow]
    });
    $[58] = liveStatusRows;
  } else {
    liveStatusRows = $[58];
  }
  return liveStatusRows;
}
`;
const roots = [];
afterAll(() => roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true })));
const tree = (text = SESSION) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fork-cat-mount-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "ui/screens"), { recursive: true });
  fs.writeFileSync(path.join(root, "ui/screens/main-session.js"), text);
  return openTree(root);
};

describe("patch 69: cat mount", () => {
  test("the live status rows end with the cat's mount", async () => {
    const t = tree();
    await patch.apply(t);
    const s = t.read("ui/screens/main-session.js");
    expect(s).toContain("children: [retryBannerRow, queuedStepsRow, replyChannelStatusRow, spinnerRow, syncPendingRow, connectionStatusRow, meowCat()]");
    expect(s).toContain('import { meowCat } from "../../meow-pet/cat-mount.js";');
    await patch.apply(t);
    expect(t.read("ui/screens/main-session.js")).toBe(s);
    await patch.assert(t);
  });
  test("a tree without the rows is an AnchorMissing", async () => {
    await expect(patch.apply(tree(SESSION.replaceAll("liveStateRowMounted", "other")))).rejects.toBeInstanceOf(AnchorMissing);
    await expect(patch.assert(tree())).rejects.toBeInstanceOf(AnchorMissing);
  });
});
