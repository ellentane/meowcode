// The cat's floor (meow-pet/floor-view.js) and patch 69 that puts it above the prompt. The view's
// pure parts run against the generated tree (MEOWCODE_SRC=<the customized tree>); the patch runs on
// a fixture in upstream's 2.1.312 shape.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTree, AnchorMissing } from "../tools/fork/lib/patch.js";
import patch from "../customize/patches/69-cat-floor.js";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/floor-view.js`);
const suite = present ? describe : describe.skip;
const { floorRows, floorWorld, floorCells, traceCells, FLOOR_ROWS } = present ? await import(`${SRC}/meow-pet/floor-view.js`) : {};

const render = (over = {}) => ({ x: 20, y: 3, pose: "sit", facing: "right", effects: [], props: [], ...over });
const text = (rows) => rows.map((r) => r.map((c) => c.ch).join(""));

suite("the floor", () => {
  test("the floor hides on small terminals", () => {
    expect(floorRows({ rows: 23, columns: 120 })).toBe(0);
    expect(floorRows({ rows: 40, columns: 39 })).toBe(0);
    expect(floorRows({ rows: 40, columns: 120 })).toBe(4);
    expect(FLOOR_ROWS).toBe(4);
  });
  test("its world is one platform along the bottom row, with the prompt near the left", () => {
    const w = floorWorld(100);
    expect(w).toMatchObject({ width: 100, height: 4, platforms: [{ x0: 0, x1: 99, y: 3 }] });
    expect(w.prompt.x).toBeGreaterThan(0);
    expect(w.prompt.x).toBeLessThan(20);
  });
  test("the cat's cells sit in the bottom three rows at its x, and nothing else is drawn", () => {
    const rows = floorCells(render(), 60, "quadrant");
    expect(rows).toHaveLength(4);
    for (const r of rows) expect(r).toHaveLength(60);
    const t = text(rows);
    expect(t[0].trim()).toBe("");
    expect(t[1].slice(20, 29)).toBe(" ▗▙▖ ▗▟▖ ");
    expect(t[1].slice(0, 20).trim()).toBe("");
    expect(t[3].slice(29).trim()).toBe("");
    expect(rows[2].slice(20, 29).some((c) => c.kind === "face")).toBe(true);
  });
  test("a hop draws it one row up, and effects go above its head", () => {
    const rows = floorCells(render({ y: 2, effects: [{ glyph: "♥", dx: 3, dy: -1, ttl: 1 }] }), 60, "quadrant");
    expect(text(rows)[0].slice(20, 29)).toBe(" ▗▙▖ ▗▟▖ ");
    // the effect's row is above the band: it is clipped, not wrapped
    expect(text(rows).join("")).not.toContain("♥");
    const sitting = floorCells(render({ effects: [{ glyph: "♥", dx: 3, dy: -1, ttl: 1 }] }), 60, "quadrant");
    expect(text(sitting)[0][23]).toBe("♥");
    expect(sitting[0][23].kind).toBe("effect");
  });
  test("the yarn is drawn on the floor; things past the edges are clipped", () => {
    const rows = floorCells(render({ x: 55, props: [{ kind: "yarn", x: 70, y: 3 }, { kind: "yarn", x: 5, y: 3 }] }), 60, "quadrant");
    expect(rows.every((r) => r.length === 60)).toBe(true);
    expect(rows[3][5].kind).toBe("yarn");
  });
  test("a wide effect glyph never leaves a row wider than the band", () => {
    const rows = floorCells(render({ effects: [{ glyph: "zz", dx: 8, dy: -1, ttl: 1 }] }), 30, "quadrant");
    expect(rows.every((r) => r.length === 30)).toBe(true);
  });
});

suite("traces", () => {
  const text = (rows) => rows.map((r) => r.map((c) => c.ch).join(""));
  test("paw prints lead to the edge it left by, with where it went", () => {
    const rows = traceCells({ side: "right", at: 0, title: "proj", name: "Mochi" }, 60, 5_000);
    expect(rows).toHaveLength(4);
    expect(text(rows)[3].trimEnd().endsWith("·")).toBe(true);
    expect(text(rows)[3].slice(0, 30).trim()).toBe("");
    expect(text(rows)[2]).toContain("Mochi → proj");
    expect(text(rows)[2].trimEnd().length).toBeLessThanOrEqual(60);
  });
  test("a wide name keeps the row as wide as the band", () => {
    const rows = traceCells({ side: "right", at: 0, title: "プロジェクト", name: "猫ちゃん" }, 30, 1_000);
    const width = (r) => r.reduce((n, c) => n + (c.ch === "" ? 0 : /[\u3000-\u9fff\uff00-\uffef]/.test(c.ch) ? 2 : 1), 0);
    for (const r of rows) expect(width(r)).toBe(30);
  });
  test("they fade: fewer prints as the minute goes by", () => {
    const count = (age) => text(traceCells({ side: "left", at: 0, title: null, name: null }, 60, age))[3].split("·").length - 1;
    expect(count(1_000)).toBeGreaterThan(count(50_000));
    expect(text(traceCells({ side: "left", at: 0, title: null, name: null }, 60, 1_000))[2]).toContain("The cat");
  });
  test("through the door: no prints, just where it went", () => {
    const rows = traceCells({ side: null, at: 0, title: "other", name: null }, 60, 1_000);
    expect(text(rows)[3].includes("·")).toBe(false);
    expect(text(rows).join("")).toContain("The cat → other");
  });
});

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
const tree = (text = SESSION) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fork-cat-floor-"));
  fs.mkdirSync(path.join(root, "ui/screens"), { recursive: true });
  fs.writeFileSync(path.join(root, "ui/screens/main-session.js"), text);
  return openTree(root);
};

describe("patch 69: cat floor", () => {
  test("the live status rows end with the floor", async () => {
    const t = tree();
    await patch.apply(t);
    const s = t.read("ui/screens/main-session.js");
    expect(s).toContain("children: [retryBannerRow, queuedStepsRow, replyChannelStatusRow, spinnerRow, syncPendingRow, connectionStatusRow, meowFloor()]");
    expect(s).toContain('import { meowFloor } from "../../meow-pet/floor-view.js";');
    await patch.apply(t);
    expect(t.read("ui/screens/main-session.js")).toBe(s);
    await patch.assert(t);
  });
  test("a tree without the rows is an AnchorMissing", async () => {
    await expect(patch.apply(tree(SESSION.replaceAll("liveStateRowMounted", "other")))).rejects.toBeInstanceOf(AnchorMissing);
    await expect(patch.assert(tree())).rejects.toBeInstanceOf(AnchorMissing);
  });
});
