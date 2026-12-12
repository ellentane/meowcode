// Drawing the cat as sixel images (meow-pet/sixel-view.js): the encoding (read back by a small
// sixel decoder), fitting a picture to the cells it may use, drawing only on blank cells, and the
// erase that goes ahead of the next frame. Imports the generated tree (MEOWCODE_SRC=<the
// customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/sixel-view.js`);
const suite = present ? describe : describe.skip;
const { createSixelView, sixelSeq, quantize, opaqueBox, fitSixel } = present ? await import(`${SRC}/meow-pet/sixel-view.js`) : {};
const { palette, paint, frame } = present ? await import(`${SRC}/meow-pet/neko.js`) : {};

const grid = { x: 0, y: 0, cols: 40, rows: 20, cell: { w: 10, h: 20 } };
const pos = (c, r) => `\x1b[${r + 1};${c + 1}H`;

// a sixel image -> { w, h, px: Map("x,y" -> [r,g,b] in percent) }
function decode(seq) {
  const body = /^\x1bP0;1;0q"1;1;(\d+);(\d+)([\s\S]*)\x1b\\$/.exec(seq);
  if (!body) throw new Error("not a clear-background sixel image with raster attributes");
  const [, w, h, data] = body;
  const regs = new Map(), px = new Map();
  let x = 0, y = 0, reg = 0;
  for (let i = 0; i < data.length; ) {
    const ch = data[i];
    if (ch === "#") {
      const m = /^#(\d+)(?:;2;(\d+);(\d+);(\d+))?/.exec(data.slice(i));
      if (m[2] !== undefined) regs.set(Number(m[1]), [Number(m[2]), Number(m[3]), Number(m[4])]);
      else reg = Number(m[1]);
      i += m[0].length;
      continue;
    }
    if (ch === "$") { x = 0; i++; continue; }
    if (ch === "-") { x = 0; y += 6; i++; continue; }
    let n = 1, c = ch;
    if (ch === "!") {
      const m = /^!(\d+)(.)/.exec(data.slice(i));
      n = Number(m[1]); c = m[2]; i += m[0].length;
    } else i++;
    const bits = c.charCodeAt(0) - 63;
    for (let k = 0; k < n; k++, x++) for (let b = 0; b < 6; b++) if (bits & (1 << b)) px.set(`${x},${y + b}`, regs.get(reg));
  }
  return { w: Number(w), h: Number(h), px };
}

function solid(w, h, at) {
  const rgba = new Uint8Array(w * h * 4);
  for (const [x, y, c] of at) rgba.set([...c, 255], (y * w + x) * 4);
  return { w, h, rgba };
}

suite("encoding", () => {
  test("a picture reads back pixel for pixel, after its padding", () => {
    const img = solid(4, 8, [[0, 0, [255, 0, 0]], [3, 7, [0, 0, 255]], [1, 3, [0, 255, 0]]]);
    const out = decode(sixelSeq(img, undefined, 2, 5));
    expect([out.w, out.h]).toEqual([6, 13]);
    expect(out.px.get("2,5")).toEqual([100, 0, 0]);
    expect(out.px.get("5,12")).toEqual([0, 0, 100]);
    expect(out.px.get("3,8")).toEqual([0, 100, 0]);
    expect(out.px.size).toBe(3);
  });
  test("only the part asked for is drawn", () => {
    const img = solid(4, 4, [[0, 0, [255, 0, 0]], [2, 2, [0, 0, 255]]]);
    const out = decode(sixelSeq(img, { x: 2, y: 2, w: 2, h: 2 }));
    expect([...out.px.keys()]).toEqual(["0,0"]);
  });
  test("the painted cat keeps its opaque pixels and drops the shadow, in at most 16 colours", () => {
    const img = paint(frame("idle"), palette({}));
    const seq = sixelSeq(img);
    const out = decode(seq);
    let opaque = 0;
    for (let i = 3; i < img.rgba.length; i += 4) if (img.rgba[i] >= 128) opaque++;
    expect(out.px.size).toBe(opaque);
    expect(new Set([...seq.matchAll(/#(\d+);2;/g)].map((m) => m[1])).size).toBeLessThanOrEqual(16);
  });
  test("quantize merges the closest colours until few enough are left", () => {
    const counts = new Map([["0,0,0", 5], ["2,2,2", 5], ["255,255,255", 5]]);
    const pal = quantize(counts, 2);
    expect(pal).toHaveLength(2);
    expect(pal).toContainEqual([255, 255, 255]);
    expect(pal).toContainEqual([1, 1, 1]);
  });
});

suite("fitting", () => {
  // made in the tests: a skipped suite still runs its body, where the tree isn't loaded
  const img = solid(20, 30, [[5, 5, [9, 9, 9]], [14, 24, [9, 9, 9]]]);
  const box = () => opaqueBox(img);
  const all = () => true;
  test("the opaque box is cut out of the picture", () => {
    expect(box()).toEqual({ x: 5, y: 5, w: 10, h: 20 });
  });
  test("the offset inside the first cell, and the cells its sixel bands cover", () => {
    const spot = fitSixel(23, 30, img, box(), grid, all);
    // opaque part at (28, 35): column 2 offset 8, row 1 offset 15; 15 + 20 = 35 px, 36 in bands: 2 rows
    expect(spot).toEqual({ col: 2, row: 1, X: 8, Y: 15, src: { x: 5, y: 5, w: 10, h: 20 }, cols: 2, rows: 2 });
  });
  test("rows it may not use are cut off, above and below", () => {
    const top = fitSixel(23, 30, img, box(), grid, (r) => r >= 2);
    expect(top).toMatchObject({ row: 2, Y: 0, src: { y: 10, h: 15 } });
    const bottom = fitSixel(23, 30, img, box(), grid, (r) => r <= 1);
    expect(bottom.rows).toBe(1);
    expect(bottom.Y + bottom.src.h).toBeLessThanOrEqual(18);
    expect(fitSixel(23, 30, img, box(), grid, () => false)).toBeNull();
  });
});

suite("the view", () => {
  const cat = { name: "idle", x: 100, y: 200, rise: 0, edits: {} };
  const view = () => {
    const v = createSixelView();
    v.setPalette(palette({}));
    return v;
  };
  const blank = () => true;
  test("draws the cat after the frame, and erases nothing the first time", () => {
    const v = view();
    const { pre, post } = v.draw({ cat, grid, pos, blank });
    expect(pre).toBe("");
    expect(post).toMatch(/^\x1b7\x1b\[\d+;\d+H\x1bP0;1;0q/);
    expect(post.endsWith("\x1b\\\x1b8")).toBe(true);
    expect(v.placed).toBe(true);
  });
  test("a frame where nothing moved draws nothing and erases nothing", () => {
    const v = view();
    v.draw({ cat, grid, pos, blank });
    expect(v.draw({ cat, grid, pos, blank })).toEqual({ pre: "", post: "" });
  });
  test("a move erases the last pictures ahead of the frame, row by row, then draws again", () => {
    const v = view();
    v.draw({ cat, grid, pos, blank });
    const { pre, post } = v.draw({ cat: { ...cat, x: 160 }, grid, pos, blank });
    expect(pre).toMatch(/^\x1b7\x1b\[0m(\x1b\[\d+;\d+H\x1b\[\d+X)+\x1b8$/);
    expect(post).toContain("\x1bP");
  });
  test("a changed frame draws again where it stands", () => {
    const v = view();
    v.draw({ cat, grid, pos, blank });
    const { pre, post } = v.draw({ cat, grid, pos, blank, force: true });
    expect(pre).not.toBe("");
    expect(post).toContain("\x1bP");
  });
  test("nothing goes over a cell that isn't blank", () => {
    const v = view();
    const { post } = v.draw({ cat, grid, pos, blank: (c, r) => !(c === 12 && r === 8) });
    expect(post).toBe("");
    expect(v.placed).toBe(false);
  });
  test("nothing goes on the window's last row or where the renderer can't reach", () => {
    const v = view();
    const low = { ...cat, y: grid.rows * grid.cell.h };
    const { post } = v.draw({ cat: low, grid, pos, blank });
    const rows = [...post.matchAll(/\x1b\[(\d+);\d+H/g)].map((m) => Number(m[1]) - 1);
    expect(rows.every((r) => r < grid.rows - 1)).toBe(true);
    expect(v.draw({ cat, grid, pos: () => undefined, blank: () => true }).post).toBe("");
  });
  test("the cat gone: its pictures are erased once", () => {
    const v = view();
    v.draw({ cat, grid, pos, blank });
    const { pre, post } = v.draw({ cat: null, grid, pos, blank });
    expect(pre).not.toBe("");
    expect(post).toBe("");
    expect(v.placed).toBe(false);
    expect(v.clear()).toBe("");
  });
  test("clear hands over the erase of what is on screen, once", () => {
    const v = view();
    v.draw({ cat, grid, pos, blank });
    expect(v.clear()).toMatch(/\x1b\[\d+X/);
    expect(v.clear()).toBe("");
  });
});
