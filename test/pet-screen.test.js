// The cat in the renderer (meow-pet/screen-view.js) and the text cat (meow-pet/cell-view.js): ledges
// found in the frame, the kitty cat or the text cat, drawing only on blank cells, cleaning up after
// itself, and the mouse. A fake frame and a fake runtime stand in for the renderer's and the
// session's. Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/screen-view.js`) && fs.existsSync(`${SRC}/meow-pet/cell-view.js`);
const suite = present ? describe : describe.skip;
const { promptKeepOut, catFrame, catOutput, catOverlay, catPointer, catClick, setScreenRuntime, setCatLook } = present ? await import(`${SRC}/meow-pet/screen-view.js`) : {};
const { cellCat, catCells, paintCat, eraseCat, hitTest, catClickKind } = present ? await import(`${SRC}/meow-pet/cell-view.js`) : {};
const { rng } = present ? await import(`${SRC}/meow-pet/brain.js`) : {};
const { petSprite } = present ? await import(`${SRC}/meow-pet/sprites.js`) : {};
const { palette, place, frame, hitMask, SCALE } = present ? await import(`${SRC}/meow-pet/neko.js`) : {};
const quadrant = (pose, facing) => petSprite(pose, facing, "quadrant");
const sextant = (pose, facing) => petSprite(pose, facing, "sextant");

// A screen from lines of text; a wide glyph takes its cell (width 1) and a spacer after it (width 2),
// as the renderer stores them.
function screenFrom(lines, width = 40, height = lines.length) {
  const cells = Array.from({ length: height }, () => Array.from({ length: width }, () => ({ char: " ", width: 0, painted: false })));
  lines.forEach((line, y) => {
    let x = 0;
    for (const ch of line) {
      if (x >= width) break;
      const wide = /[　-鿿＀-￯]/.test(ch) || ch.codePointAt(0) > 0x1f000;
      cells[y][x] = { char: ch, width: wide ? 1 : 0, painted: false };
      if (wide && x + 1 < width) cells[y][x + 1] = { char: "", width: 2, painted: false };
      x += wide ? 2 : 1;
    }
  });
  return {
    width,
    height,
    cells,
    at: (x, y) => cells[y][x],
    blank: (x, y) => {
      const c = cells[y][x];
      return c.width === 0 && (c.char === " " || c.char === "") && !c.painted;
    },
    set: (x, y, cell) => {
      cells[y][x] = { ...cell };
    },
  };
}
const render = (over = {}) => ({ x: 4, y: 2, pose: "sit", facing: "right", effects: [], props: [], ...over });
const look = { styleOf: (c) => (c.kind === "face" ? 2 : 1), blankStyle: 0 };

// ---- the renderer's side: a frame in its shape, its accessors, a style pool --------------------

// A frame as the renderer hands it to catFrame: `cells` holds two words per cell (the first is
// what the row fingerprints read), cellAt/setCell are its accessors.
function frameFrom(lines, width = 40, height = lines.length) {
  const s = screenFrom(lines, width, height);
  const screen = { width, height, emptyStyleId: 0, cells: new Int32Array(width * height * 2), rows: s.cells };
  const word = (c) => ((c.char.codePointAt(0) ?? 0) * 31 + (c.styleId ?? 0)) | 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) screen.cells[(y * width + x) * 2] = word(s.cells[y][x]);
  const cellAt = (scr, i) => scr.rows[Math.floor(i / width)][i % width];
  const setCell = (scr, x, y, cell) => {
    scr.rows[y][x] = { char: cell.char, width: cell.width, styleId: cell.styleId };
    scr.cells[(y * width + x) * 2] = word(scr.rows[y][x]);
  };
  const text = () => screen.rows.map((r) => r.map((c) => c.char || " ").join(""));
  return { screen, cellAt, setCell, text };
}
function stylePool() {
  let next = 1;
  return { generation: 0, get: () => [], intern: () => next++ };
}
const draw = (f, pool, ctx = {}) => catFrame(f.screen, pool, f.cellAt, f.setCell, { cursor: { x: 5, y: f.screen.height - 1 }, ...ctx });

const GRID = { x: 100, y: 50, cols: 40, rows: 12, cell: { w: 10, h: 20 } };
// a runtime as the session's facade: the cat (desktop px) in this window or null, the grid, and
// what the renderer told it
function fakeRuntime(grid = GRID) {
  const told = { ledges: [], interact: [] };
  const subs = new Set();
  let cat = null;
  return {
    told,
    show(next) {
      cat = next;
      for (const fn of subs) fn();
    },
    render: () => cat,
    grid: () => grid,
    setLedges: (l) => told.ledges.push(l),
    interact: (...args) => (told.interact.push(args), true),
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}
// the keeper's cat message, its box starting at column `col` and its feet on the line under `row`
const catAt = (col, row, over = {}) => ({ room: "a", x: GRID.x + col * 10, y: GRID.y + (row + 1) * 20, name: "idle", edits: {}, rise: 0, pose: "sit", facing: "right", effects: [], props: [], dust: [], ...over });
const textLook = { sprite: quadrant, paint: () => "rgb(200,100,200)", eyes: "rgb(10,10,10)", yarn: "rgb(1,2,3)", subtle: "rgb(4,5,6)", effects: {} };
const theme = { meow_body: "rgb(226,112,214)", subtle: "rgb(120,106,140)" };
const pos = (c, r) => `\x1b[${r + 1};${c + 1}H`;
function fakeImages() {
  let next = 1000;
  return { allocate: () => next++, transmit: (id, fn) => (fn(id), true), free() {} };
}
const commands = (out) => [...out.matchAll(/\x1b_G([^;\x1b]*)\x1b\\/g)].map((m) => Object.fromEntries(m[1].split(",").map((kv) => kv.split("="))));

suite("ledges from the frame", () => {
  const TEXT = "  hello world, this is text";
  test("a full screen still yields ledges: a run of text with a blank row above it", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    const f = frameFrom(["", TEXT, TEXT, TEXT, TEXT, "", TEXT, "❯ x"]);
    draw(f, stylePool(), { cursor: { x: 3, y: 7 } });
    expect(rt.told.ledges).toEqual([{ ledges: [{ c0: 2, c1: 26, row: 1 }, { c0: 2, c1: 26, row: 6 }], keepOut: [{ y0: 7, y1: 7 }], scrolled: 0, prompt: { col: 3 } }]);
    setScreenRuntime(null);
  });
  test("a ledge is at least the cat's width, 64 px in the terminal's cells", () => {
    const lines = ["", "  abc", "", "  abcdefg"];
    const rows = (rt) => rt.told.ledges.at(-1).ledges.map((l) => l.row);
    // 10 px cells: 7 columns
    const narrow = fakeRuntime();
    setScreenRuntime(narrow);
    draw(frameFrom(lines), stylePool(), { cursor: undefined, cell: { w: 10, h: 20 } });
    expect(rows(narrow)).toEqual([3]);
    // 22 px cells, from the runtime's grid: 3 columns
    const wide = fakeRuntime({ ...GRID, cell: { w: 22, h: 44 } });
    setScreenRuntime(wide);
    draw(frameFrom(lines), stylePool(), { cursor: undefined });
    expect(rows(wide)).toEqual([1, 3]);
    setScreenRuntime(null);
  });
  test("the scan reruns only when the frame changes, and says how far it scrolled", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    const lines = ["", "first line of text", "", "second line of text", "", "third line of text", "", "fourth line of text", "", "fifth line"];
    const pool = stylePool();
    draw(frameFrom(lines), pool, { cursor: undefined });
    draw(frameFrom(lines), pool, { cursor: undefined });
    expect(rt.told.ledges).toHaveLength(1);
    expect(rt.told.ledges[0]).not.toHaveProperty("prompt");
    draw(frameFrom([...lines.slice(2), "", "sixth line of text"]), pool, { cursor: undefined });
    expect(rt.told.ledges).toHaveLength(2);
    expect(rt.told.ledges[1].scrolled).toBe(2);
    setScreenRuntime(null);
  });
});

suite("the prompt box", () => {
  test("Review I1: the rows from the prompt box's top rule down are kept out", () => {
    const rule = "─".repeat(40);
    const s = screenFrom(["", "", "", "  hello world, this is text  ", "", "", "", rule, "❯ a", "  b", "  c", "  longer line of text here", rule], 40, 13);
    expect(promptKeepOut(s, 8)).toEqual([{ y0: 7, y1: 12 }]);
  });
  test("no rule above the cursor: from the cursor row down", () => {
    const s = screenFrom(["", "", "", "text text text text", "❯ x"], 40, 5);
    expect(promptKeepOut(s, 4)).toEqual([{ y0: 4, y1: 4 }]);
    expect(promptKeepOut(s, -1)).toEqual([]);
  });
});

suite("the text cat in the frame", () => {
  test("drawn at the cell nearest the keeper's position, in blank cells, until it leaves", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook(textLook);
    const f = frameFrom(["", "", "", "  hello world, this is text"]);
    const pool = stylePool();
    // 3 px right of column 4 and 4 px above the line under row 2: still column 4, feet on row 2
    rt.show(catAt(4, 2, { x: GRID.x + 43, y: GRID.y + 56, effects: [{ glyph: "♥", x: GRID.x + 205, y: GRID.y + 25 }] }));
    draw(f, pool);
    expect(f.text()[0].slice(4, 13)).toBe(" ▗▙▖ ▗▟▖ ");
    expect(f.text()[2].slice(4, 13).trim()).not.toBe("");
    expect(f.text()[1][20]).toBe("♥");
    expect(f.text()[3]).toBe("  hello world, this is text".padEnd(40));
    expect(catOverlay()).toBe(true);
    rt.show(null);
    draw(f, pool);
    expect(f.text().slice(0, 3).join("").trim()).toBe("");
    expect(catOverlay()).toBe(false);
    setScreenRuntime(null);
  });
  test("cellCat: the box and the yarn snap to cell lines, a hop lifts the feet, an effect takes its cell", () => {
    expect(cellCat(catAt(4, 2, { x: GRID.x + 46 }), GRID)).toMatchObject({ x: 5, y: 2, pose: "sit", facing: "right" });
    expect(cellCat(catAt(4, 2, { rise: 20 }), GRID).y).toBe(1);
    const c = cellCat(catAt(4, 2, { effects: [{ glyph: "z", x: GRID.x + 59, y: GRID.y + 39 }], props: [{ kind: "yarn", x: GRID.x + 201, y: GRID.y + 60 }] }), GRID);
    expect(c.effects).toEqual([{ glyph: "z", x: 5, y: 1 }]);
    expect(c.props).toEqual([{ kind: "yarn", x: 20, y: 2 }]);
    expect(cellCat(null, GRID)).toBe(null);
  });
});

suite("drawing the text cat", () => {
  test("the cat's cells sit at its place, its feet on row y", () => {
    const cells = catCells(render(), quadrant);
    expect(Math.min(...cells.map((c) => c.y))).toBe(0);
    expect(Math.max(...cells.map((c) => c.y))).toBe(2);
    expect(Math.min(...cells.map((c) => c.x))).toBeGreaterThanOrEqual(4);
  });
  test("drawn on blank cells, then erased back to blank", () => {
    const s = screenFrom(["", "", "", "  hello world, this is text  "]);
    const written = paintCat(s, catCells(render(), quadrant), look);
    expect(written.length).toBeGreaterThan(10);
    eraseCat(s, written, look);
    for (let y = 0; y < 3; y++) for (let x = 0; x < 40; x++) expect(s.blank(x, y)).toBe(true);
  });
  test("a cell the frame has drawn over since is not erased", () => {
    const s = screenFrom(["", "", "", "  hello world, this is text  "]);
    const written = paintCat(s, catCells(render(), quadrant), look);
    const w = written[0];
    s.set(w.x, w.y, { char: "Q", width: 0, painted: false });
    eraseCat(s, written, look);
    expect(s.at(w.x, w.y).char).toBe("Q");
  });
  test("Review I3: half way out of the screen, the part still on it is drawn", () => {
    const s = screenFrom(["", "", "", "  hello world, this is text plus some more"], 40, 4);
    const written = paintCat(s, catCells(render({ x: 35 }), quadrant), look);
    expect(written.filter((w) => w.kind === "body" || w.kind === "face").length).toBeGreaterThan(5);
  });
  test("a cat that would cover text is not drawn at all", () => {
    const s = screenFrom(["", "      abc", "", "  hello world, this is text  "]);
    expect(paintCat(s, catCells(render(), quadrant), look)).toEqual([]);
    expect(s.at(6, 1).char).toBe("a");
  });
  test("effects go only where the frame is blank", () => {
    const s = screenFrom(["         X", "", "", "", "  hello world, this is text  "]);
    const r = render({ y: 3, effects: [{ glyph: "♥", x: 9, y: 0 }, { glyph: "?", x: 5, y: 0 }] });
    const written = paintCat(s, catCells(r, quadrant), look);
    expect(s.at(9, 0).char).toBe("X");
    expect(written.some((w) => w.char === "?")).toBe(true);
  });
  test("property: the cat never covers text", () => {
    const random = rng(5);
    for (let n = 0; n < 300; n++) {
      const lines = Array.from({ length: 12 }, () => (random() < 0.4 ? " ".repeat(Math.floor(random() * 10)) + "word ".repeat(Math.floor(random() * 6)) + (random() < 0.2 ? "猫猫" : "") : ""));
      const s = screenFrom(lines, 40, 12);
      const before = s.cells.map((row) => row.map((c) => ({ ...c })));
      const x = Math.floor(random() * 32);
      const y = Math.floor(random() * 12);
      const fx = [{ glyph: "♥", x: x + Math.floor(random() * 9), y: y - 3 }];
      const written = paintCat(s, catCells(render({ x, y, pose: ["sit", "walk1", "sleep", "roll"][n % 4], effects: fx }), n % 2 ? sextant : quadrant), look);
      for (const w of written) {
        const b = before[w.y][w.x];
        expect(b.width === 0 && (b.char === " " || b.char === "")).toBe(true);
      }
    }
  });
});

suite("the kitty cat", () => {
  test("catOutput is empty in cell mode and places the cat in kitty mode; then no text cat is drawn", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    const f = frameFrom(["", "", "", "  hello world, this is text"]);
    const pool = stylePool();
    rt.show(catAt(4, 2));
    draw(f, pool);
    expect(catOverlay()).toBe(true);
    const images = fakeImages();
    expect(catOutput({ alt: true, pos, images, kitty: false })).toBe("");
    const out = catOutput({ alt: true, pos, images, kitty: true });
    expect(commands(out).filter((c) => c.a === "p")).toHaveLength(1);
    expect(out).toContain(pos(4, 0));
    // the next frame is the kitty cat's: the text cat is put back to blank and not drawn again
    draw(f, pool);
    expect(f.text().slice(0, 3).join("").trim()).toBe("");
    expect(catOverlay()).toBe(false);
    setScreenRuntime(null);
  });
  test("catOutput clears the placements once after the cat leaves the window", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    const images = fakeImages();
    rt.show(catAt(4, 2));
    expect(catOutput({ alt: true, pos, images, kitty: true })).toContain("a=p");
    rt.show(null);
    const out = catOutput({ alt: true, pos, images, kitty: true });
    expect(commands(out).filter((c) => c.a === "d")).toHaveLength(1);
    expect(catOutput({ alt: true, pos, images, kitty: true })).toBe("");
    setScreenRuntime(null);
  });
});

suite("switching views", () => {
  test("a switch between the text cat and the kitty cat asks for a frame at once", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    rt.show(catAt(4, 2));
    let frames = 0;
    draw(frameFrom(["", "", "", "  hello world, this is text"]), stylePool(), { schedule: () => frames++ });
    const images = fakeImages();
    catOutput({ alt: true, pos, images, kitty: false });
    const before = frames;
    catOutput({ alt: true, pos, images, kitty: true });
    expect(frames).toBe(before + 1);
    catOutput({ alt: true, pos, images, kitty: true });
    expect(frames).toBe(before + 1);
    catOutput({ alt: true, pos, images, kitty: false });
    expect(frames).toBe(before + 2);
    setScreenRuntime(null);
  });
  test("a new image allocator clears the old view's placements", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    rt.show(catAt(4, 2));
    catOutput({ alt: true, pos, images: fakeImages(), kitty: true });
    const out = catOutput({ alt: true, pos, images: fakeImages(), kitty: true });
    expect(commands(out).map((c) => c.a)).toEqual(["d", "p"]);
    setScreenRuntime(null);
  });
});

suite("the mouse", () => {
  test("Review M2: a press that misses the cat forgets an old grab, so a drag-select is not swallowed", () => {
    const calls = [];
    setScreenRuntime({ interact: (...x) => calls.push(x), render: () => null, grid: () => GRID });
    expect(catPointer("down", 3, 3)).toBe(false);
    expect(catPointer("move", 10, 3)).toBe(false);
    expect(catPointer("up", 10, 3)).toBe(false);
    expect(calls).toEqual([]);
    setScreenRuntime(null);
  });
  test("the text cat: a click on the cat pets it; on the yarn knocks it along; on blank space it is a spot; on text nothing", () => {
    const s = screenFrom(["", "", "", "  hello world, this is text  "]);
    const r = render({ props: [{ kind: "yarn", x: 20, y: 2 }] });
    const written = paintCat(s, catCells(r, quadrant), look);
    const onCat = written.find((w) => w.kind === "body");
    expect(catClickKind(written, onCat.x, onCat.y, true)).toBe("cat");
    expect(catClickKind(written, 20, 2, true)).toBe("yarn");
    expect(catClickKind(written, 30, 1, true)).toBe("spot");
    expect(catClickKind(written, 5, 3, false)).toBe(null);
  });
  test("hitTest finds the text cat by the cells it drew", () => {
    const s = screenFrom(["", "", "", "  hello world, this is text  "]);
    const written = paintCat(s, catCells(render(), quadrant), look);
    expect(hitTest(written, written[0].x, written[0].y)).toBe(true);
    expect(hitTest(written, 39, 0)).toBe(false);
  });

  // the cells of a 10x20 grid whose centre is inside the kitty cat's box, split by whether the
  // frame has a pixel there
  function kittyCells(cat) {
    const at = place(cat.name, cat.x, cat.y, cat.rise);
    const drawn = hitMask(frame(cat.name, cat.edits));
    const on = [], off = [];
    for (let row = 0; row < GRID.rows; row++)
      for (let col = 0; col < GRID.cols; col++) {
        const sx = Math.floor((GRID.x + (col + 0.5) * 10 - at.x) / SCALE), sy = Math.floor((GRID.y + (row + 0.5) * 20 - at.y) / SCALE);
        if (sx < 0 || sy < 0 || sx >= 32 || sy >= 32) continue;
        (drawn(sx, sy) ? on : off).push([col, row]);
      }
    return { on, off };
  }
  test("the kitty cat: a click on a clear pixel of its box is not a pet; one on the cat is", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    const cat = catAt(10, 8);
    rt.show(cat);
    catOutput({ alt: true, pos, images: fakeImages(), kitty: true });
    const { on, off } = kittyCells(cat);
    expect(on.length).toBeGreaterThan(0);
    expect(off.length).toBeGreaterThan(0);
    expect(catClick(...off[0], true)).toBe("spot");
    expect(rt.told.interact).toEqual([["spot", { x: off[0][0], y: off[0][1] }]]);
    expect(catClick(...on[0], true)).toBe("cat");
    expect(rt.told.interact.at(-1)).toEqual(["pet"]);
    // a press and release on the cat pets it, in cells
    expect(catPointer("down", ...off[0])).toBe(false);
    expect(catPointer("down", ...on[0])).toBe(true);
    expect(catPointer("up", ...on[0])).toBe(true);
    expect(rt.told.interact.at(-1)).toEqual(["pet", { x: on[0][0], y: on[0][1] }]);
    setScreenRuntime(null);
  });
});

suite("the kitty yarn", () => {
  test("a click on the yarn knocks it along: it stands on the line its y names", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    // the yarn's feet on the line under row 8, the cat well away from it
    rt.show(catAt(2, 8, { props: [{ kind: "yarn", x: GRID.x + 200, y: GRID.y + 180 }] }));
    catOutput({ alt: true, pos, images: fakeImages(), kitty: true });
    expect(catClick(20, 8, true)).toBe("yarn");
    expect(catClick(20, 9, true)).toBe("spot");
    setScreenRuntime(null);
  });
});

// last: a throw turns the cat off for the rest of the module's life
suite("guarding", () => {
  test("a draw that throws after the cat was placed deletes its placements once", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    let broken = false;
    const images = { ...fakeImages(), allocate: ((next) => () => { if (broken) throw new Error("no images"); return next++; })(1000) };
    rt.show(catAt(4, 2));
    expect(catOutput({ alt: true, pos, images, kitty: true })).toContain("a=p");
    broken = true;
    rt.show(catAt(4, 2, { name: "alert" })); // a new picture: the allocator is asked, and throws
    const out = catOutput({ alt: true, pos, images, kitty: true });
    expect(commands(out).map((c) => c.a)).toEqual(["d"]);
    expect(catOutput({ alt: true, pos, images, kitty: true })).toBe("");
    setScreenRuntime(null);
  });
  test("a kitty view that throws turns the cat off: no output, no cells, no clicks", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    rt.show(catAt(4, 2));
    const broken = { allocate: () => { throw new Error("no images"); }, transmit: () => true, free() {} };
    expect(catOutput({ alt: true, pos, images: broken, kitty: true })).toBe("");
    expect(catOutput({ alt: true, pos, images: fakeImages(), kitty: false })).toBe("");
    const f = frameFrom(["", "", "", "  hello world, this is text"]);
    draw(f, stylePool());
    expect(f.text().slice(0, 3).join("").trim()).toBe("");
    expect(catOverlay()).toBe(false);
    expect(catClick(5, 1, true)).toBe(null);
    setScreenRuntime(null);
  });
});

// ---- patch 71 on a fixture in the renderer's 2.1.312 shape (after patch 45) -----------------------
import os from "node:os";
import path from "node:path";
import { openTree, AnchorMissing } from "../tools/fork/lib/patch.js";
import patch71 from "../customize/patches/71-cat-screen.js";

const RENDERER = `import { scrimFrameStart, scrimFrame } from "../../meow-scrim.js";
function setScreenCell(screen, x2, y2, cell) {
  if (x2 < 0 || y2 < 0 || x2 >= screen.width || y2 >= screen.height) {
    return;
  }
  let charId = internChar(screen, cell.char);
  let damage = screenCellWriter.setCell(screen.cells, screen.width, x2, y2, charId, packCellWord(cell.styleId, 0, cell.width));
}
class Ink {
  onRender() {
    let renderedFrame = this.renderer({
      prevFrameContaminated: frameContaminated,
      overlayActive: H
    });
    scrimFrame(renderedFrame.screen, this.stylePool, getScreenCellByIndex, setScreenCellStyle); // meowcode: dialog scrim
    if (renderedFrame.layoutShifted || frameContaminated) {
      renderedFrame.screen.damage = full;
    }
  }
  dispatchMouseClick(col, row, button, mods) {
    if (!this.altScreenActive) {
      return "unhandled";
    }
    let targetNode = hitTest(this.rootNode, col, row);
    let isBlankCell = shouldCountTextBlankCells(this.rootNode, this.frontFrame.screen, targetNode, col, row) && !this.litWhereClicked(targetNode, col, row);
    let hyperlink = this.getHyperlinkAt(col, row);
    let clickEvent = new MouseEvent(col, row, isBlankCell, hyperlink, button, mods);
    return "unhandled";
  }
  handlePointerPress(col, row, button, mods, fine) {
    if (!this.altScreenActive) {
      return false;
    }
    this.releasePointerCapture(col, row, mods, fine, true);
    return true;
  }
  handlePointerDrag(col, row, mods, fine) {
    let pointerCapture = this.pointerCapture;
    return true;
  }
  handlePointerRelease(col, row, mods, fine) {
    return this.releasePointerCapture(col, row, mods, fine, false);
  }
}
`;
const rtree = (text = RENDERER) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fork-cat-screen-"));
  fs.mkdirSync(path.join(root, "vendor/ink"), { recursive: true });
  fs.writeFileSync(path.join(root, "vendor/ink/screen-renderer.js"), text);
  fs.writeFileSync(path.join(root, "meow-scrim.js"), "export {};\n");
  return openTree(root);
};

describe("patch 71: cat screen", () => {
  test("the frame loop draws the cat right before the scrim, with the renderer's own cell writer", async () => {
    const t = rtree();
    await patch71.apply(t);
    const s = t.read("vendor/ink/screen-renderer.js");
    expect(s).toContain('    catFrame(renderedFrame.screen, this.stylePool, getScreenCellByIndex, setScreenCell, { alt: this.altScreenActive, cursor: renderedFrame.cursor, schedule: this.scheduleRender }); // meowcode: the cat\n    scrimFrame(renderedFrame.screen, this.stylePool, getScreenCellByIndex, setScreenCellStyle); // meowcode: dialog scrim\n');
    expect(s).toContain('import { catFrame, catPointer, catClick, catOverlay } from "../../meow-pet/screen-view.js";');
  });
  test("Review C1: while the cat is on screen the renderer treats the frame as overlaid (no scroll blit of old cat cells)", async () => {
    const t = rtree();
    await patch71.apply(t);
    expect(t.read("vendor/ink/screen-renderer.js")).toContain("      overlayActive: H || catOverlay()\n");
  });
  test("the pointer handlers and the click dispatch ask the cat first", async () => {
    const t = rtree();
    await patch71.apply(t);
    const s = t.read("vendor/ink/screen-renderer.js");
    expect(s).toMatch(/if \(!this\.altScreenActive\) \{\n      return false;\n    \}\n    if \(catPointer\("down", col, row\)\) return true; \/\/ meowcode: the cat\n/);
    expect(s).toMatch(/handlePointerDrag\(col, row, mods, fine\) \{\n    if \(catPointer\("move", col, row\)\) return true; \/\/ meowcode: the cat\n/);
    expect(s).toMatch(/handlePointerRelease\(col, row, mods, fine\) \{\n    if \(catPointer\("up", col, row\)\) return true; \/\/ meowcode: the cat\n/);
    expect(s).toMatch(/let isBlankCell = [^\n]+;\n    if \(catClick\(col, row, isBlankCell\) === "cat"\) return "handled"; \/\/ meowcode: the cat\n/);
  });
  test("apply twice equals apply once; assert passes; an unpatched tree fails assert", async () => {
    const t = rtree();
    await patch71.apply(t);
    const once = t.read("vendor/ink/screen-renderer.js");
    await patch71.apply(t);
    expect(t.read("vendor/ink/screen-renderer.js")).toBe(once);
    await patch71.assert(t);
    await expect(patch71.assert(rtree())).rejects.toBeInstanceOf(AnchorMissing);
  });
  test("without patch 45's scrim line there is nothing to anchor to", async () => {
    await expect(patch71.apply(rtree(RENDERER.replace(/^.*meowcode: dialog scrim\n/m, "")))).rejects.toBeInstanceOf(AnchorMissing);
  });
});
