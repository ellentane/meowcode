// The cat in the renderer (meow-pet/screen-view.js) and the text cat (meow-pet/cell-view.js): ledges
// found in the frame, in terminal rows in either renderer, the kitty cat or the text cat, drawing
// only on blank cells, cleaning up after itself, paw prints after it left, and the mouse. A fake frame and a fake runtime stand in for the renderer's and the
// session's. Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/screen-view.js`) && fs.existsSync(`${SRC}/meow-pet/cell-view.js`);
const suite = present ? describe : describe.skip;
const { promptKeepOut, promptBox, frameTop, tracePrints, catFrame, catOutput, catPrelude, catOverlay, catPointer, catClick, catSuspend, setScreenRuntime, setCatLook } = present ? await import(`${SRC}/meow-pet/screen-view.js`) : {};
const { cellCat, catCells, paintCat, eraseCat, hitTest, catClickKind } = present ? await import(`${SRC}/meow-pet/cell-view.js`) : {};
const { rng } = present ? await import(`${SRC}/meow-pet/brain.js`) : {};
const { petSprite } = present ? await import(`${SRC}/meow-pet/sprites.js`) : {};
const { palette, place, frame, hitMask, SCALE } = present ? await import(`${SRC}/meow-pet/neko.js`) : {};
const { startCat } = present ? await import(`${SRC}/meow-pet/runtime.js`) : {};
const { createSenseHub } = present ? await import(`${SRC}/meow-pet/senses.js`) : {};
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
// a runtime as the session's facade: the cat (desktop px) in this window or null, its paw prints,
// the grid, and what the renderer told it
function fakeRuntime(grid = GRID) {
  const told = { ledges: [], interact: [], screen: [], suspends: 0, frames: 0, asker: null };
  const subs = new Set();
  let cat = null;
  let trace = null;
  let holds = true;
  return {
    told,
    // false: the cat is drawn here while it crosses from a neighbour, whose room holds it
    holdIt(v) {
      holds = v;
    },
    holding: () => holds,
    show(next) {
      cat = next;
      for (const fn of subs) fn();
    },
    leave(next) {
      cat = null;
      trace = next;
      for (const fn of subs) fn();
    },
    render: () => cat,
    traces: () => trace,
    grid: () => grid,
    setScreen: (s) => told.screen.push(s),
    setLedges: (l) => told.ledges.push(l),
    interact: (...args) => (told.interact.push(args), true),
    suspend: () => told.suspends++,
    framed: () => told.frames++,
    wantFrames: (fn) => (told.asker = fn),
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
    expect(rt.told.ledges).toEqual([{ ledges: [{ c0: 2, c1: 26, row: 1 }, { c0: 2, c1: 26, row: 6 }], keepOut: [], scrolled: 0, prompt: { col: 3 }, floor: 8 }]);
    setScreenRuntime(null);
  });
  test("a ledge is at least the cat's width, 64 px in the terminal's cells", () => {
    const lines = ["", "  abc", "", "  abcdefg"];
    const rows = (rt) => rt.told.ledges.at(-1).ledges.map((l) => l.row);
    // 10 px cells, as the terminal reports them: 7 columns
    const narrow = fakeRuntime();
    setScreenRuntime(narrow);
    draw(frameFrom(lines), stylePool(), { cursor: undefined, cell: { width: 10, height: 20 } });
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

suite("the terminal's cell", () => {
  test("the terminal's cell size goes to the runtime once, and again when it changes", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    const pool = stylePool();
    draw(frameFrom(["", "  abc"]), pool);
    expect(rt.told.screen).toEqual([]);
    draw(frameFrom(["", "  abc"]), pool, { cell: { width: 22, height: 44 } });
    draw(frameFrom(["", "  abcd"]), pool, { cell: { width: 22, height: 44 } });
    expect(rt.told.screen).toEqual([{ cell: { w: 22, h: 44 } }]);
    draw(frameFrom(["", "  abc"]), pool, { cell: { width: 11, height: 22 } });
    expect(rt.told.screen).toEqual([{ cell: { w: 22, h: 44 } }, { cell: { w: 11, h: 22 } }]);
    // a new runtime hears it afresh; a cell not known yet is not told
    const next = fakeRuntime();
    setScreenRuntime(next);
    draw(frameFrom(["", "  abc"]), pool, { cell: undefined });
    draw(frameFrom(["", "  abc"]), pool, { cell: { width: 11, height: 22 } });
    expect(next.told.screen).toEqual([{ cell: { w: 11, h: 22 } }]);
    setScreenRuntime(null);
  });
});

suite("the default renderer's rows", () => {
  const TEXT = "  hello world, this is text";
  const f = (height, cursorY, rows) => ({ screen: { height }, cursor: { y: cursorY }, viewport: { height: rows } });
  test("frameTop: the terminal row of the frame's first row, as upstream places images there", () => {
    expect(frameTop(f(10, 9, 30), 0)).toBe(0); // a live area shorter than the terminal
    expect(frameTop(f(50, 49, 30), 0)).toBe(-20); // taller: its last row is the terminal's
    expect(frameTop(f(50, 50, 30), 0)).toBe(-21); // the cursor on the row under it
    expect(frameTop(f(50, 49, 30), 25)).toBe(-25); // more rows already scrolled out
    expect(frameTop(undefined, 0)).toBe(0);
  });
  test("ledges and the rows kept out are told in terminal rows; a ledge above the terminal is dropped", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    // frame row 2 is the terminal's first: the ledge on frame row 1 is above it
    draw(frameFrom(["", TEXT, "", TEXT, "", "", "", "❯ x"]), stylePool(), { cursor: { x: 3, y: 7 }, top: -2 });
    expect(rt.told.ledges).toEqual([{ ledges: [{ c0: 2, c1: 26, row: 1 }], keepOut: [], scrolled: 0, prompt: { col: 3 }, floor: 6 }]);
    setScreenRuntime(null);
  });
  test("Final review C1: the default renderer tells the first row under its frame, fullscreen doesn't", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    draw(frameFrom(["", TEXT, "", "❯ x"]), stylePool(), { cursor: { x: 3, y: 3 }, alt: false, top: 0 });
    expect(rt.told.ledges.at(-1).floor).toBe(4);
    // taller than the terminal: rows 0-1 are above it, so the frame ends at terminal row 2
    draw(frameFrom(["", TEXT, "", "", "❯ x"]), stylePool(), { cursor: { x: 3, y: 4 }, alt: false, top: -2 });
    expect(rt.told.ledges.at(-1).floor).toBe(3);
    draw(frameFrom(["", TEXT, "", "", "", "❯ x"]), stylePool(), { cursor: { x: 3, y: 5 }, alt: true, top: 0 });
    expect(rt.told.ledges.at(-1)).not.toHaveProperty("floor");
    setScreenRuntime(null);
  });
  test("Final review C1: the kitty paw prints stand on this frame's last row, by the top catOutput is given", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    const images = fakeImages();
    draw(frameFrom(["", "", "", ""]), stylePool(), { top: 0 });
    rt.leave({ room: "a", side: "left", at: Date.now(), title: "other", name: null });
    const rows = [];
    // this frame starts a row above the terminal: its last row is terminal row 2
    const out = catOutput({ alt: false, pos: (c, r) => (rows.push(r), pos(c, r)), top: -1, images, kitty: true });
    expect(commands(out).filter((c) => c.a === "p")).toHaveLength(6);
    expect(new Set(rows)).toEqual(new Set([3]));
    rt.leave(null);
    catOutput({ alt: false, pos, top: -1, images, kitty: true });
    catOutput({ alt: false, pos, images, kitty: false });
    setScreenRuntime(null);
  });
  test("a terminal whose DA1 has 4 gets the sixel cat: drawn after the frame, its last pictures erased ahead of the next", async () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    const blankFrame = () => frameFrom(["", "", "", "", "", "", "", "", "", "", "", ""]);
    let asked = 0;
    const askDa1 = () => (asked++, Promise.resolve({ type: "da1", params: [62, 4, 22] }));
    draw(blankFrame(), stylePool(), { top: 0, askDa1 });
    await Promise.resolve();
    await Promise.resolve();
    rt.show(catAt(10, 8));
    const f = blankFrame();
    draw(f, stylePool(), { top: 0, askDa1 });
    expect(asked).toBe(1);
    const out = catOutput({ alt: false, pos, top: 0, images: fakeImages(), kitty: false });
    expect(out).toContain("\x1bP0;1;0q");
    expect(catPrelude()).toBe("");
    // no text cat in the frame's cells
    expect(f.screen.rows.flat().every((c) => c.char === " " || c.char === "")).toBe(true);
    expect(catOverlay()).toBe(true);
    // the cat moves: the next frame starts with the erase of where it was
    rt.show(catAt(20, 8));
    draw(blankFrame(), stylePool(), { top: 0, askDa1 });
    const moved = catOutput({ alt: false, pos, top: 0, images: fakeImages(), kitty: false });
    expect(moved).toContain("\x1bP");
    expect(catPrelude()).toMatch(/\x1b\[\d+X/);
    // kitty graphics win where the terminal has both; the sixel pictures go ahead of that frame
    draw(blankFrame(), stylePool(), { top: 0, askDa1 });
    catOutput({ alt: false, pos, top: 0, images: fakeImages(), kitty: true });
    expect(catPrelude()).toMatch(/\x1b\[\d+X/);
    catOutput({ alt: false, pos, images: fakeImages(), kitty: false, exiting: true });
    rt.leave(null);
    setScreenRuntime(null);
  });
  test("a terminal whose DA1 has no 4 keeps the text cat", async () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    const askDa1 = () => Promise.resolve({ type: "da1", params: [62, 22] });
    draw(frameFrom(Array(12).fill("")), stylePool(), { top: 0, askDa1 });
    await Promise.resolve();
    rt.show(catAt(10, 8));
    draw(frameFrom(Array(12).fill("")), stylePool(), { top: 0, askDa1 });
    expect(catOutput({ alt: false, pos, top: 0, images: fakeImages(), kitty: false })).toBe("");
    const f = frameFrom(Array(12).fill(""));
    draw(f, stylePool(), { top: 0, askDa1 });
    expect(f.screen.rows.flat().some((c) => c.char !== " " && c.char !== "")).toBe(true);
    rt.leave(null);
    setScreenRuntime(null);
  });
  test("the frame moving up the terminal is a scroll, as is its content moving up the frame", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    const pool = stylePool();
    const lines = ["", "first line of text", "", "second line of text", "", "third line of text", "", "fourth line of text", "", "fifth line"];
    draw(frameFrom(lines), pool, { cursor: undefined, top: 0 });
    draw(frameFrom(lines), pool, { cursor: undefined, top: -1 });
    expect(rt.told.ledges.map((l) => l.scrolled)).toEqual([0, 1]);
    expect(rt.told.ledges[1].ledges.map((l) => l.row)).toEqual([2, 4, 6, 8]);
    draw(frameFrom([...lines.slice(2), "", "sixth line of text"]), pool, { cursor: undefined, top: -2 });
    expect(rt.told.ledges.at(-1).scrolled).toBe(3);
    setScreenRuntime(null);
  });
  test("the text cat at a terminal row is drawn at its frame row", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook(textLook);
    const fr = frameFrom(["", TEXT, "", "", "", "", "", TEXT]);
    // feet on terminal row 4: frame rows 4 to 6 with the frame two rows above the terminal's top
    rt.show(catAt(4, 4));
    draw(fr, stylePool(), { top: -2 });
    expect(fr.text()[4].slice(4, 13)).toBe(" ▗▙▖ ▗▟▖ ");
    expect(fr.text()[6].slice(4, 13).trim()).not.toBe("");
    rt.show(null);
    draw(fr, stylePool(), { top: -2 });
    setScreenRuntime(null);
  });
  test("catOutput places by the top it is given for this frame, not the one catFrame saw", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    rt.show(catAt(4, 2));
    draw(frameFrom(["", "", "", "", "", ""]), stylePool(), { top: -2 });
    const rows = [];
    catOutput({ alt: false, pos: (c, r) => (rows.push(r), pos(c, r)), top: -1, images: fakeImages(), kitty: true });
    // the picture's top is on terminal row 0; with the frame now starting at row -1 that is frame row 1
    // (the last frame's top, -2, would say 2)
    expect(rows).toEqual([1]);
    rt.show(null);
    catOutput({ alt: false, pos, images: fakeImages(), kitty: false });
    setScreenRuntime(null);
  });
  test("the kitty cat is placed by frame row; a click is told to the cat in terminal rows", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    rt.show(catAt(4, 2));
    draw(frameFrom(["", "", "", "", "", ""]), stylePool(), { top: -2 });
    const rows = [];
    const out = catOutput({ alt: false, pos: (c, r) => (rows.push(r), pos(c, r)), images: fakeImages(), kitty: true });
    // the picture's top is on terminal row 0, frame row 2
    expect(rows).toEqual([2]);
    expect(out).toContain(pos(4, 2));
    expect(catClick(30, 5, true)).toBe("spot");
    expect(rt.told.interact.at(-1)).toEqual(["spot", { x: 30, y: 3 }]);
    rt.show(null);
    catOutput({ alt: false, pos, images: fakeImages(), kitty: false });
    setScreenRuntime(null);
  });
});

suite("paw prints", () => {
  test("tracePrints: six prints leading off the side it left, the farthest gone first, over a minute", () => {
    expect(tracePrints({ side: "right", at: 0 }, 40, 0)).toEqual([38, 34, 30, 26, 22, 18]);
    expect(tracePrints({ side: "left", at: 0 }, 40, 0)).toEqual([1, 5, 9, 13, 17, 21]);
    // through the floor or the top: no way along the floor to show
    expect(tracePrints({ side: "down", at: 0 }, 40, 0)).toEqual([]);
    expect(tracePrints({ side: "up", at: 0 }, 40, 0)).toEqual([]);
    expect(tracePrints({ side: "right", at: 0 }, 40, 10_001)).toEqual([38, 34, 30, 26, 22]);
    expect(tracePrints({ side: "right", at: 0 }, 40, 59_999)).toEqual([38]);
    expect(tracePrints({ side: "right", at: 0 }, 40, 60_000)).toEqual([]);
    expect(tracePrints({ side: "left", at: 0 }, 10, 0)).toEqual([1, 5, 9]);
    // through the door: no prints
    expect(tracePrints({ side: null, at: 0 }, 40, 0)).toEqual([]);
    expect(tracePrints(null, 40, 0)).toEqual([]);
  });
  test("the text cat's prints go on the frame's last row, on blank cells, and go when the trace does", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook(textLook);
    const pool = stylePool();
    let frames = 0;
    const fr = frameFrom(["", "  some text here", "", "x".padStart(39)]);
    draw(fr, pool, { schedule: () => frames++ });
    rt.leave({ room: "a", side: "right", at: Date.now(), title: "other", name: null });
    expect(frames).toBe(1);
    draw(fr, pool);
    // column 38 holds text; the rest of the prints are drawn
    expect([...fr.text()[3]].flatMap((ch, x) => (ch === "·" ? [x] : []))).toEqual([18, 22, 26, 30, 34]);
    expect(fr.text()[3][38]).toBe("x");
    expect(catOverlay()).toBe(true);
    rt.leave(null);
    draw(fr, pool);
    expect(fr.text()[3]).toBe("x".padStart(39) + " ");
    expect(catOverlay()).toBe(false);
    setScreenRuntime(null);
  });
  test("the kitty prints stand on the frame's last row, each under its own placement", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    const images = fakeImages();
    rt.show(catAt(4, 2));
    draw(frameFrom(["", "", "", ""]), stylePool());
    catOutput({ alt: true, pos, images, kitty: true });
    rt.leave({ room: "a", side: "left", at: Date.now(), title: "other", name: null });
    const out = catOutput({ alt: true, pos, images, kitty: true });
    // the cat's placement goes; six prints, the paw's 8 px resting on the line under row 3
    expect(commands(out).filter((c) => c.a === "d").map((c) => c.p)).toEqual(["1"]);
    const placed = commands(out).filter((c) => c.a === "p");
    expect(placed.map((c) => c.p)).toEqual(["20", "21", "22", "23", "24", "25"]);
    expect(placed[0]).toMatchObject({ X: "0", Y: "12" });
    for (const col of [1, 5, 9, 13, 17, 21]) expect(out).toContain(pos(col, 3));
    // the trace is over: the prints are cleared once
    rt.leave(null);
    expect(commands(catOutput({ alt: true, pos, images, kitty: true })).filter((c) => c.a === "d")).toHaveLength(6);
    expect(catOutput({ alt: true, pos, images, kitty: true })).toBe("");
    catOutput({ alt: true, pos, images, kitty: false });
    setScreenRuntime(null);
  });
});

suite("the prompt box", () => {
  test("Final review I1: the prompt box's top rule is a ledge across its width, the rows under it are kept out", () => {
    const rule = "─".repeat(40);
    const s = screenFrom(["", "", "", "  hello world, this is text  ", "", "", "", rule, "❯ a", "  b", "  c", "  longer line of text here", rule], 40, 13);
    expect(promptBox(s)).toEqual({ ledge: { c0: 0, c1: 39, row: 7 }, keepOut: [{ y0: 8, y1: 12 }] });
    expect(promptKeepOut(s)).toEqual([{ y0: 8, y1: 12 }]);
    // a rule a column in from each side is still the box's; one further in is the transcript's
    const inset = (n) => screenFrom(["text", "", " ".repeat(n) + "─".repeat(40 - 2 * n), "❯ a"], 40, 4);
    expect(promptBox(inset(1)).ledge).toEqual({ c0: 1, c1: 38, row: 2 });
    expect(promptBox(inset(2)).ledge).toBe(null);
  });
  test("Final review I1: in fullscreen, with the cursor inside the box and text right above it, the rule is told as a ledge", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    const rule = "─".repeat(40);
    // the row above the rule is text: the scan alone would find no ledge there
    draw(frameFrom(["", "  hello world, this is text", "  more text right above it", rule, "❯ typing", rule, "  footer"]), stylePool(), { cursor: { x: 9, y: 4 }, alt: true });
    const told = rt.told.ledges.at(-1);
    expect(told.ledges).toEqual([{ c0: 2, c1: 26, row: 1 }, { c0: 0, c1: 39, row: 3 }]);
    expect(told.keepOut).toEqual([{ y0: 4, y1: 6 }]);
    setScreenRuntime(null);
  });
  test("the floor is the prompt's rule: the prompt and the status lines under it are no place for the cat", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    const rule = "─".repeat(40);
    const lines = ["", "  hello world, this is text", "", rule, "❯ typing", rule, "  status line one", "  status line two"];
    draw(frameFrom(lines), stylePool(), { cursor: { x: 9, y: 4 }, alt: false, top: -2 });
    expect(rt.told.ledges.at(-1).floor).toBe(1); // frame row 3, terminal row 1
    draw(frameFrom(lines), stylePool(), { cursor: { x: 9, y: 4 }, alt: true, top: 0 });
    expect(rt.told.ledges.at(-1).floor).toBe(3);
    setScreenRuntime(null);
  });
  test("a dialog in the prompt's place: the floor stays where the rule was above the frame's end", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    const rule = "─".repeat(40);
    const prompt = ["", "  hello world, this is text", "", rule, "❯ typing", rule, "  status line one", "  status line two"];
    const dialog = ["", "  hello world, this is text", "", "", "  Do you want to proceed?", "  1. Yes", "  2. No", "", "  esc to cancel"];
    // fullscreen with no rule seen yet: no floor of its own (the grid's bottom)
    draw(frameFrom(dialog), stylePool(), { cursor: { x: 0, y: 8 }, alt: true, top: 0 });
    expect(rt.told.ledges.at(-1).floor).toBeUndefined();
    draw(frameFrom(prompt), stylePool(), { cursor: { x: 9, y: 4 }, alt: true, top: 0 });
    expect(rt.told.ledges.at(-1).floor).toBe(3);
    // the dialog's frame is a row taller: five rows up from its end, as the rule was
    draw(frameFrom(dialog), stylePool(), { cursor: { x: 0, y: 8 }, alt: true, top: 0 });
    expect(rt.told.ledges.at(-1).floor).toBe(4);
    draw(frameFrom(dialog), stylePool(), { cursor: { x: 0, y: 8 }, alt: false, top: -3 });
    expect(rt.told.ledges.at(-1).floor).toBe(1);
    setScreenRuntime(null);
  });
  test("the paw prints stand on the prompt's rule, not on the status lines", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook(textLook);
    const rule = "─".repeat(40);
    const fr = frameFrom(["", "  some text here", "", rule, "❯ typing", rule, "  status line"]);
    const pool = stylePool();
    draw(fr, pool, { cursor: { x: 9, y: 4 } });
    rt.leave({ room: "a", side: "left", at: Date.now(), title: "other", name: null });
    draw(fr, pool, { cursor: { x: 9, y: 4 } });
    expect([...fr.text()[2]].filter((ch) => ch === "·")).toHaveLength(6);
    expect(fr.text()[6]).not.toContain("·");
    rt.leave(null);
    draw(fr, pool, { cursor: { x: 9, y: 4 } });
    setScreenRuntime(null);
  });
  test("no rule on the frame: no box, and nothing kept out", () => {
    const s = screenFrom(["", "", "", "text text text text", "❯ x"], 40, 5);
    expect(promptBox(s)).toEqual({ ledge: null, keepOut: [] });
    expect(promptKeepOut(s)).toEqual([]);
  });

  // Frames as Meowcode draws them, 60 columns wide. The renderer's cursor is not where you type:
  // it is parked under the frame (the default renderer) or on its last row (fullscreen), so the
  // box is found from the frame alone.
  const W = 60;
  const RULE = "─".repeat(W);
  const said = ["⏺ Here is what changed in the gait:", "  the turn now goes through the frame facing you.", ""];
  const status = ["  ? for shortcuts                         ◐ medium · /effort", "  ⏵⏵ accept edits on (shift+tab to cycle)"];
  const prompt = (...typed) => [RULE, ...(typed.length ? typed : ["❯ "]).map((t, i) => (i ? `  ${t}` : `❯ ${t}`.trimEnd() || "❯")), RULE, ...status];
  const topOf = (lines, opts) => promptBox(screenFrom(lines, W), opts).ledge?.row ?? null;
  // what the renderer hands the cat as the cursor
  const parked = (lines, alt) => ({ cursor: { x: 0, y: alt ? lines.length - 1 : lines.length }, alt, top: 0 });
  const floorTold = (lines, alt) => {
    const rt = fakeRuntime({ ...GRID, cols: W, rows: 40 });
    setScreenRuntime(rt);
    draw(frameFrom(lines, W), stylePool(), parked(lines, alt));
    setScreenRuntime(null);
    return rt.told.ledges.at(-1);
  };

  test("the idle prompt: the floor is its top rule in both renderers, wherever the renderer parks its cursor", () => {
    const lines = [...said, ...prompt()];
    expect(topOf(lines)).toBe(3);
    for (const alt of [false, true]) {
      const told = floorTold(lines, alt);
      expect(told.floor).toBe(3);
      expect(told.keepOut).toEqual([{ y0: 4, y1: lines.length - 1 }]);
      expect(told.ledges.at(-1)).toEqual({ c0: 0, c1: W - 1, row: 3 });
    }
  });
  test("the spinner and the todo list over the prompt are not the box", () => {
    const working = ["⏺ Bash(bun test test/pet-gait.test.js)", "  ⎿  Running…", "", "✻ Cooking… (12s · ↓ 1.2k tokens · esc to interrupt)", "  ⎿  ☒ Read the gait", "     ☐ Fix the turn", "     ☐ Run the tests", ""];
    expect(topOf([...working, ...prompt()])).toBe(working.length);
  });
  test("a prompt of many lines: the top rule, however far over the bottom one", () => {
    const typed = Array.from({ length: 18 }, (_, i) => `line ${i + 1} of a long prompt`);
    const lines = [...said, ...prompt(...typed)];
    expect(topOf(lines)).toBe(3);
    for (const alt of [false, true]) expect(floorTold(lines, alt).floor).toBe(3);
  });
  test("a title in the top rule, and the list of commands under the prompt", () => {
    const titled = "─".repeat(8) + " plan mode " + "─".repeat(W - 19);
    const list = ["  /cat      the cat: how it is and where", "  /clear    start a new conversation", "  /compact  keep a summary", "  /config   settings", "  /cost     this session's cost"];
    const lines = [...said, titled, "❯ /c", RULE, ...list];
    expect(topOf(lines)).toBe(3);
  });
  test("a permission dialog in the prompt's place: its top rule is the floor, its body is kept out", () => {
    const dialog = [
      "⏺ Bash(rm -rf build)",
      "",
      RULE,
      " Bash command",
      "",
      "   rm -rf build",
      "   Remove the build directory",
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. Yes, and don't ask again for rm commands in this project",
      "   3. No, and tell Meow what to do differently (esc)",
    ];
    expect(promptBox(screenFrom(dialog, W))).toEqual({ ledge: { c0: 0, c1: W - 1, row: 2 }, keepOut: [{ y0: 3, y1: dialog.length - 1 }] });
    for (const alt of [false, true]) expect(floorTold(dialog, alt).floor).toBe(2);
  });
  test("a dialog showing a plan with a rule and a table in it: still the dialog's own top rule", () => {
    const plan = [
      ...said,
      RULE,
      " Ready to code?",
      "",
      " Here is the plan:",
      "   Fix the cat",
      "   " + "─".repeat(W - 6),
      "   ┌──────────┬──────────────┐",
      "   │ file     │ change       │",
      "   ├──────────┼──────────────┤",
      "   │ gait.js  │ the turn     │",
      "   └──────────┴──────────────┘",
      "",
      " Would you like to proceed?",
      " ❯ 1. Yes, and auto-accept edits",
      "   2. Yes, and manually approve edits",
      "   3. No, keep planning",
    ];
    expect(topOf(plan)).toBe(3);
  });
  test("rules in the transcript are not the box: markdown's, a command's output, a box drawn all round", () => {
    const transcript = [
      "⏺ Two parts:",
      "",
      "  " + "─".repeat(W - 2),
      "",
      "  the second part",
      "",
      "⏺ Bash(printf '─%.0s' {1..60})",
      "  ⎿  " + "─".repeat(W - 5),
      "",
      "⏺ " + "─".repeat(W - 2),
      "",
      "╭" + "─".repeat(W - 2) + "╮",
      "│ a note in a box" + " ".repeat(W - 17) + "│",
      "╰" + "─".repeat(W - 2) + "╯",
      "",
    ];
    // on their own they are no box at all
    expect(promptBox(screenFrom(transcript, W))).toEqual({ ledge: null, keepOut: [] });
    // and right over the prompt they don't lift the floor off the prompt's rule
    expect(topOf([...transcript, ...prompt()])).toBe(transcript.length);
    expect(topOf([...transcript, RULE, " Do you want to proceed?", " ❯ 1. Yes", "   2. No"])).toBe(transcript.length);
  });
  test("only what the terminal shows counts: a rule scrolled off its top is not the box", () => {
    const tall = [RULE, ...Array.from({ length: 30 }, (_, i) => `  row ${i}`)];
    expect(topOf(tall)).toBe(0);
    expect(topOf(tall, { rows: 24 })).toBe(null);
    // nor one further up the frame than a prompt could be tall
    const far = [RULE, ...Array.from({ length: 40 }, (_, i) => `  row ${i}`), ...prompt()];
    expect(topOf(far)).toBe(41);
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
    // a frame drawn a little under the foot line (the spin's back view) doesn't lower the text cat
    expect(cellCat(catAt(4, 2, { rise: -12 }), GRID).y).toBe(2);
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

suite("exit and suspend", () => {
  // an allocator that remembers what is live
  function liveImages() {
    let next = 1000;
    const live = new Set();
    return { live, allocate: () => (live.add(next), next++), transmit: (id, fn) => (fn(id), true), free: (id) => live.delete(id) };
  }
  const withEverything = () => catAt(4, 2, { effects: [{ glyph: "♥", x: GRID.x + 100, y: GRID.y + 20 }], props: [{ kind: "yarn", x: GRID.x + 200, y: GRID.y + 60 }], dust: [{ x: GRID.x + 30, y: GRID.y + 58 }] });
  test("Final review I2: on exit every placement and picture is deleted, once", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    const images = liveImages();
    rt.show(withEverything());
    const placed = commands(catOutput({ alt: true, pos, images, kitty: true })).filter((c) => c.a === "p");
    expect(placed.map((c) => c.p)).toEqual(["1", "2", "10", "11"]);
    expect(images.live.size).toBe(4);
    // the frame upstream draws while it unmounts: the cat is still there, but goes
    const out = catOutput({ alt: true, pos, images, kitty: true, exiting: true });
    expect(commands(out).filter((c) => c.a === "p")).toEqual([]);
    expect(commands(out).filter((c) => c.a === "d").map((c) => c.p).sort()).toEqual(["1", "10", "11", "2"]);
    expect(images.live.size).toBe(0);
    expect(catOutput({ alt: true, pos, images, kitty: true, exiting: true })).toBe("");
    rt.show(null);
    catOutput({ alt: true, pos, images, kitty: false });
    setScreenRuntime(null);
  });
  test("Final review I2: before a suspend every placement and picture is deleted; the next frame places the cat again", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    const images = liveImages();
    rt.show(withEverything());
    catOutput({ alt: true, pos, images, kitty: true });
    const out = catSuspend();
    expect(commands(out).filter((c) => c.a === "d").map((c) => c.p).sort()).toEqual(["1", "10", "11", "2"]);
    expect(images.live.size).toBe(0);
    expect(catSuspend()).toBe("");
    // resumed: uploaded (through the allocator) and placed again
    const back = catOutput({ alt: true, pos, images, kitty: true });
    expect(images.live.size).toBe(4);
    expect(commands(back).filter((c) => c.a === "p").map((c) => c.p)).toEqual(["1", "2", "10", "11"]);
    rt.show(null);
    catOutput({ alt: true, pos, images, kitty: true });
    catOutput({ alt: true, pos, images, kitty: false });
    setScreenRuntime(null);
  });
  test("an attached background session draws the kitty cat when the attached terminal shows kitty graphics, and uploads anew on each attach", () => {
    const rt = fakeRuntime();
    let gen = 1;
    let kittyThere = true;
    rt.attached = () => ({ on: true, kitty: kittyThere, generation: gen });
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    const images = liveImages();
    let uploads = 0;
    const counted = { ...images, allocate: (...a) => (uploads++, images.allocate(...a)) };
    rt.show(catAt(4, 2));
    // upstream says no kitty graphics (a background session never asks): the attached terminal does
    const first = catOutput({ alt: true, pos, images: counted, kitty: false });
    expect(commands(first).filter((c) => c.a === "p").map((c) => c.p)).toEqual(["1"]);
    expect(uploads).toBe(1);
    catOutput({ alt: true, pos, images: counted, kitty: false });
    expect(uploads).toBe(1);
    // attached again: the new terminal has none of the pictures
    gen = 2;
    const again = catOutput({ alt: true, pos, images: counted, kitty: false });
    expect(commands(again).filter((c) => c.a === "p").map((c) => c.p)).toEqual(["1"]);
    expect(uploads).toBe(2);
    // a terminal without kitty graphics attached: the text cat
    kittyThere = false;
    const text = catOutput({ alt: true, pos, images: counted, kitty: false });
    expect(commands(text).filter((c) => c.a === "p")).toEqual([]);
    rt.show(null);
    catOutput({ alt: true, pos, images: counted, kitty: false });
    setScreenRuntime(null);
  });
  test("an attached background session asks its terminal for the cell, once per attach and width", async () => {
    const rt = fakeRuntime();
    let gen = 1;
    let on = true;
    rt.attached = () => ({ on, kitty: true, generation: gen });
    setScreenRuntime(rt);
    let asks = 0;
    let frames = 0;
    const askCell = () => (asks++, Promise.resolve());
    const f = frameFrom(["hello", "", "x"]);
    draw(f, stylePool(), { askCell, schedule: () => frames++ });
    draw(f, stylePool(), { askCell, schedule: () => frames++ });
    expect(asks).toBe(1);
    await new Promise((r) => setTimeout(r, 5));
    expect(frames).toBeGreaterThan(0); // the answer is read by the next frame
    gen = 2;
    draw(f, stylePool(), { askCell });
    expect(asks).toBe(2);
    draw(frameFrom(["hello", "", "x"], 60), stylePool(), { askCell });
    expect(asks).toBe(3);
    // no querier yet: not asked, so the next frame asks
    draw(frameFrom(["hello", "", "x"], 70), stylePool(), { askCell: () => undefined });
    draw(frameFrom(["hello", "", "x"], 70), stylePool(), { askCell });
    expect(asks).toBe(4);
    on = false;
    gen = 3;
    draw(f, stylePool(), { askCell });
    expect(asks).toBe(4); // nobody to answer
    // a session in its own terminal asked when it started
    rt.attached = () => null;
    gen = 4;
    draw(f, stylePool(), { askCell });
    expect(asks).toBe(4);
    setScreenRuntime(null);
  });

  test("a new attach's cell is told only once its terminal answers, not the last terminal's", async () => {
    const rt = fakeRuntime();
    let gen = 1;
    rt.attached = () => ({ on: true, kitty: true, generation: gen });
    setScreenRuntime(rt);
    let answer = null;
    const askCell = () => new Promise((r) => (answer = r));
    const f = frameFrom(["hello", "", "x"]);
    const cell = { width: 9, height: 20 };
    draw(f, stylePool(), { askCell, cell });
    expect(rt.told.screen).toEqual([]); // asked: waits for this terminal's answer
    answer();
    await new Promise((r) => setTimeout(r, 5));
    draw(f, stylePool(), { askCell, cell });
    expect(rt.told.screen).toEqual([{ cell: { w: 9, h: 20 } }]);
    // attached again: the same size is told again, once the new terminal answered
    gen = 2;
    draw(f, stylePool(), { askCell, cell });
    expect(rt.told.screen.length).toBe(1);
    answer();
    await new Promise((r) => setTimeout(r, 5));
    draw(f, stylePool(), { askCell, cell });
    expect(rt.told.screen).toEqual([{ cell: { w: 9, h: 20 } }, { cell: { w: 9, h: 20 } }]);
    setScreenRuntime(null);
  });
  test("each frame is told to the runtime, and the runtime can ask for one", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    let asked = 0;
    const f = frameFrom(["hello", "", "x"]);
    draw(f, stylePool(), { schedule: () => asked++ });
    draw(f, stylePool(), { schedule: () => asked++ });
    expect(rt.told.frames).toBe(2);
    rt.told.asker();
    expect(asked).toBe(1);
    setScreenRuntime(null);
  });

  test("a suspend takes this window out of the cat's rooms, whichever cat it draws", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook(textLook);
    rt.show(catAt(4, 2));
    catSuspend();
    expect(rt.told.suspends).toBe(1);
    rt.show(null);
    setScreenRuntime(null);
    expect(() => catSuspend()).not.toThrow();
  });
  test("with the text cat, exit and suspend have nothing to delete", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook(textLook);
    rt.show(catAt(4, 2));
    expect(catOutput({ alt: true, pos, images: fakeImages(), kitty: false })).toBe("");
    expect(catSuspend()).toBe("");
    expect(catOutput({ alt: true, pos, images: fakeImages(), kitty: false, exiting: true })).toBe("");
    rt.show(null);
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

suite("a crossing cat in the neighbour's window", () => {
  test("Final review I3: the window that only draws the cat doesn't pick it up, pet it or bat its yarn", () => {
    const rt = fakeRuntime();
    setScreenRuntime(rt);
    setCatLook({ ...textLook, palette: palette(theme) });
    const cat = catAt(10, 8, { props: [{ kind: "yarn", x: GRID.x + 200, y: GRID.y + 180 }] });
    rt.show(cat);
    rt.holdIt(false);
    catOutput({ alt: true, pos, images: fakeImages(), kitty: true });
    const at = place(cat.name, cat.x, cat.y, cat.rise);
    const on = [Math.floor((at.x + 32 - GRID.x) / 10), Math.floor((at.y + 40 - GRID.y) / 20)];
    expect(catPointer("down", ...on)).toBe(false);
    expect(catClick(...on, true)).toBe("spot");
    expect(catClick(20, 8, true)).toBe("spot");
    expect(rt.told.interact.map((x) => x[0])).toEqual(["spot", "spot"]);
    // the text cat too
    catOutput({ alt: true, pos, images: fakeImages(), kitty: false });
    const f = frameFrom(["", "", "", "", "", "", "", "", "", "", "", ""]);
    draw(f, stylePool());
    const drawn = f.text().findIndex((r) => r.trim());
    expect(drawn).toBeGreaterThanOrEqual(0);
    const col = [...f.text()[drawn]].findIndex((ch) => ch.trim());
    expect(catPointer("down", col, drawn)).toBe(false);
    expect(catClick(col, drawn, false)).toBe(null);
    rt.holdIt(true);
    expect(catPointer("down", col, drawn)).toBe(true);
    catPointer("up", col, drawn);
    rt.show(null);
    draw(f, stylePool());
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

// The real runtime, keeper and brain behind the real catFrame and catOutput, on fake time.
suite("the cat over time", () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function fakeTime(start = 1_800_000_000_000) {
    let now = start;
    const timers = [];
    const schedule = (fn, ms) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    };
    const advance = (ms) => {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.live = false;
        now = due.at;
        due.fn();
      }
      now = end;
    };
    return { now: () => now, schedule, advance };
  }
  const dirs = [];
  afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

  test("Final review C1: in the default renderer, with a frame shorter than the terminal, the cat stays on screen", async () => {
    const run = fs.mkdtempSync(`${os.tmpdir()}/screen-run-`);
    const cfg = fs.mkdtempSync(`${os.tmpdir()}/screen-cfg-`);
    dirs.push(run, cfg);
    const env = { XDG_RUNTIME_DIR: run, CLAUDE_CONFIG_DIR: cfg, HOME: "/nonexistent" };
    const clock = fakeTime();
    const rt = startCat({ env, interactive: true, config: { meowCat: "lively" }, hub: createSenseHub(), hypr: null, socket: `${run}/meowcode/cat-v1.sock`, seed: 1, now: clock.now, schedule: clock.schedule });
    try {
      // a 40-row terminal; the live area is the banner, the prompt box and the footer, 12 rows
      rt.setScreen({ columns: 80, rows: 40, renderer: "default", reducedMotion: false, cell: { w: 10, h: 20 } });
      setScreenRuntime(rt);
      setCatLook({ ...textLook, palette: palette(theme) });
      const rule = "─".repeat(80);
      const lines = ["", "  Meowcode v2.1.312 with a banner line", "  ~/projects/somewhere", "", "", "", "", "", rule, "❯ ", rule, "  ? for shortcuts"];
      const images = fakeImages();
      const pool = stylePool();
      // upstream's positions: nothing at or past the frame's height
      const upstream = (c, r) => (r >= 0 && r < lines.length ? pos(c, r) : undefined);
      const shown = [];
      for (let ms = 0; ms <= 32_000; ms += 50) {
        clock.advance(50);
        await sleep(2);
        const f = frameFrom(lines, 80);
        catFrame(f.screen, pool, f.cellAt, f.setCell, { alt: false, cursor: { x: 2, y: 9 }, cell: { width: 10, height: 20 }, top: 0 });
        const out = catOutput({ alt: false, pos: upstream, top: 0, images, kitty: true });
        if (ms % 1000 === 0) shown.push({ ms, cat: Boolean(rt.render()), placed: commands(out).some((c) => c.a === "p" && c.p === "1") });
      }
      const from = shown.findIndex((s) => s.placed);
      expect(from).toBeGreaterThanOrEqual(0);
      expect(from).toBeLessThan(5);
      expect(shown.slice(from).filter((s) => !s.placed)).toEqual([]);
      expect(shown.at(-1)).toEqual({ ms: 32_000, cat: true, placed: true });
    } finally {
      rt.stop();
      catOutput({ alt: false, pos, images: fakeImages(), kitty: false });
      setScreenRuntime(null);
    }
  }, 30_000);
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
import { openTree, parseModule, AnchorMissing } from "../tools/fork/lib/patch.js";
import patch71 from "../customize/patches/71-cat-screen.js";

const RENDERER = `import { env } from "../../platform/host-info.js";
import { TERMINAL_CAPABILITY_NAMES, getTerminalInfo, getTerminalCapabilities, setTerminalVersionName } from "../../ink/terminal/terminal-capabilities.js";
import { scrimFrameStart, scrimFrame } from "../../meow-scrim.js";
import { createModeQuery, createCellSizeQuery, TerminalQueryManager } from "../../ink/terminal/terminal-query-manager.js";
async function queryCellPixels(querier) {
  let [cellPixels] = await Promise.all([querier.send(createCellSizeQuery()), querier.flush()]);
  if (cellPixels) {
    setCellPixels(cellPixels);
  }
}
function setScreenCell(screen, x2, y2, cell) {
  if (x2 < 0 || y2 < 0 || x2 >= screen.width || y2 >= screen.height) {
    return;
  }
  let charId = internChar(screen, cell.char);
  let damage = screenCellWriter.setCell(screen.cells, screen.width, x2, y2, charId, packCellWord(cell.styleId, 0, cell.width));
}
class App {
  handleSuspend = () => {
    if (!this.isRawModeSupported()) {
      return;
    }
    let rawModeEnabledCount = this.rawModeEnabledCount;
    if (this.props.stdout.isTTY) {
      this.props.stdout.write(ENABLE_CURSOR_VISIBLE + DISABLE_MOUSE_TRACKING + this.props.modes.suspend());
    }
    let onContinue = () => {
      if (this.props.stdout.isTTY) {
        this.props.stdout.write(this.props.modes.resume());
      }
    };
    process.on("SIGCONT", onContinue);
    process.kill(0, "SIGTSTP");
  };
}
class Ink {
  isExiting = false;
  resync() {
    let querier = this.appRef.current?.querier;
  }
  onRender() {
    let {
      columns,
      rows
    } = this.stdoutSize();
    let renderedFrame = this.renderer({
      prevFrameContaminated: frameContaminated,
      overlayActive: H
    });
    if (this.frameSink) {
      let imageOutput = this.altScreenActive ? "" : this.terminalImages.drain();
      if (imageOutput !== "") {
        this.writeContent(imageOutput);
      }
    }
    scrimFrame(renderedFrame.screen, this.stylePool, getScreenCellByIndex, setScreenCellStyle); // meowcode: dialog scrim
    if (renderedFrame.layoutShifted || frameContaminated) {
      renderedFrame.screen.damage = full;
    }
    let previousFrame = this.frontFrame;
    let operations = compactOperations(this.log.render(previousFrame, renderedFrame));
    let xe = this.terminalImages.placeIterm(renderedFrame.screen, de ? undefined : previousFrame.screen, this.altScreenActive ? uM2(columns, rows) : cM(renderedFrame, this.displayCursor ?? renderedFrame.cursor, rows, this.log.scrolledOutRowsOf(renderedFrame) ?? 0), D ? sM2(overlayActive, this.altScreenActive && overlayActive.isPlaced && !getTerminalInfo().isTmuxPaneAsked, columns, rows) : undefined, RUs(D, getTerminalInfo().tmuxPaneAnsweredAt, performance.now()));
    if (xe !== "") {
      operations.push({
        type: "stdout",
        content: xe
      });
    }
    let imageOutput = this.terminalImages.drain();
    if (imageOutput !== "") {
      operations.unshift({
        type: "stdout",
        content: imageOutput
      });
    }
    writeOutputOperations(this.terminal, operations);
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
const roots = [];
afterAll(() => roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true })));
const rtree = (text = RENDERER) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fork-cat-screen-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "vendor/ink"), { recursive: true });
  fs.writeFileSync(path.join(root, "vendor/ink/screen-renderer.js"), text);
  fs.writeFileSync(path.join(root, "meow-scrim.js"), "export {};\n");
  return openTree(root);
};

// the third argument of the fixture's placeIterm call: where an image goes on the terminal
const POS = "this.altScreenActive ? uM2(columns, rows) : cM(renderedFrame, this.displayCursor ?? renderedFrame.cursor, rows, this.log.scrolledOutRowsOf(renderedFrame) ?? 0)";
// this frame's own top row: frameTop with the count the frame itself has by now
const TOP = "this.altScreenActive ? 0 : frameTop(renderedFrame, this.log.scrolledOutRowsOf(renderedFrame) ?? 0)";
const OUTPUT = (pos, caps = "getTerminalCapabilities", env = "env") =>
  `    { const catOut = catOutput({ alt: this.altScreenActive, pos: ${pos}, top: ${TOP}, images: this.terminalImages, kitty: ${caps}().now("kittyGraphics") && !${env}.TMUX, exiting: this.isExiting }); if (catOut) operations.push({ type: "stdout", content: catOut }); const catPre = catPrelude(); if (catPre) operations.unshift({ type: "stdout", content: catPre }); } // meowcode: the cat\n`;

describe("patch 71: cat screen", () => {
  test("the frame loop draws the cat right before the scrim, with the renderer's own cell writer, the cell size and the frame's top row", async () => {
    const t = rtree();
    await patch71.apply(t);
    const s = t.read("vendor/ink/screen-renderer.js");
    expect(s).toContain('    catFrame(renderedFrame.screen, this.stylePool, getScreenCellByIndex, setScreenCell, { alt: this.altScreenActive, cursor: renderedFrame.cursor, schedule: this.scheduleRender, cell: getTerminalInfo().cellPixels, askCell: () => { const q = this.appRef.current?.querier; return q ? queryCellPixels(q) : undefined; }, askDa1: () => { const q = this.appRef.current?.querier; return q ? q.send({ request: "\\x1b[c", match: (r) => r.type === "da1" }) : undefined; }, top: this.altScreenActive ? 0 : frameTop(renderedFrame, this.log.scrolledOutRowsOf(this.frontFrame) ?? 0) }); // meowcode: the cat\n    scrimFrame(renderedFrame.screen, this.stylePool, getScreenCellByIndex, setScreenCellStyle); // meowcode: dialog scrim\n');
    expect(s).toContain('import { catFrame, catOutput, catPrelude, catPointer, catClick, catOverlay, catSuspend, frameTop } from "../../meow-pet/screen-view.js";');
  });
  test("the kitty cat's output goes in right before the frame's image uploads are drained, with placeIterm's own positions", async () => {
    const t = rtree();
    await patch71.apply(t);
    const s = t.read("vendor/ink/screen-renderer.js");
    expect(s).toContain(`        content: xe\n      });\n    }\n${OUTPUT(POS)}    let imageOutput = this.terminalImages.drain();\n    if (imageOutput !== "") {\n      operations.unshift({`);
    // the frame sink's drain, earlier, is left alone
    expect(s).toContain('    if (this.frameSink) {\n      let imageOutput = this.altScreenActive ? "" : this.terminalImages.drain();\n');
    expect(s.split("catOutput({").length - 1).toBe(1);
  });
  test("catOutput gets its own top row, from this frame's scrolled-out count, while catFrame keeps the last frame's", async () => {
    const t = rtree();
    await patch71.apply(t);
    const s = t.read("vendor/ink/screen-renderer.js");
    expect(s).toContain("top: this.altScreenActive ? 0 : frameTop(renderedFrame, this.log.scrolledOutRowsOf(renderedFrame) ?? 0), images: this.terminalImages");
    expect(s.split("frameTop(renderedFrame, this.log.scrolledOutRowsOf(this.frontFrame) ?? 0)").length - 1).toBe(1);
  });
  test("Final review I2: the last frame tells catOutput the renderer is exiting", async () => {
    const t = rtree();
    await patch71.apply(t);
    expect(t.read("vendor/ink/screen-renderer.js")).toContain('!env.TMUX, exiting: this.isExiting }); if (catOut)');
  });
  test("Final review I2: the kitty cat is deleted before upstream writes its suspend sequence", async () => {
    const t = rtree();
    await patch71.apply(t);
    expect(t.read("vendor/ink/screen-renderer.js")).toContain(
      "    let rawModeEnabledCount = this.rawModeEnabledCount;\n    { const catOut = catSuspend(); if (catOut && this.props.stdout.isTTY) this.props.stdout.write(catOut); } // meowcode: the cat\n    if (this.props.stdout.isTTY) {\n      this.props.stdout.write(ENABLE_CURSOR_VISIBLE",
    );
    // the resume's write is left alone
    expect(t.read("vendor/ink/screen-renderer.js").split("catSuspend()").length - 1).toBe(1);
  });
  test("Final review I2: a renderer without the exiting flag or the suspend handler's write is an AnchorMissing", async () => {
    for (const text of [
      RENDERER.replace("  isExiting = false;\n", ""),
      RENDERER.replace("handleSuspend = () => {", "handlePause = () => {"),
      RENDERER.replace("    if (this.props.stdout.isTTY) {\n      this.props.stdout.write(ENABLE", "    if (this.props.stdout.isTTY) {\n      this.props.stdout.emit(ENABLE"),
    ])
      await expect(patch71.apply(rtree(text))).rejects.toBeInstanceOf(AnchorMissing);
  });
  test("the output site refuses positions that are not for the frame the cat was drawn into", async () => {
    const t = rtree(RENDERER.replaceAll("renderedFrame", "frameX").replace("scrimFrame(frameX.screen", "scrimFrame(otherFrame.screen"));
    await expect(patch71.apply(t)).rejects.toThrow(/not for the frame otherFrame/);
  });
  test("the patched renderer is still valid JavaScript", async () => {
    const t = rtree();
    await patch71.apply(t);
    await parseModule(t, "vendor/ink/screen-renderer.js", { strict: true });
  });
  test("names the module imports under another name are used as they are bound", async () => {
    const aliased = RENDERER.replace("getTerminalInfo, getTerminalCapabilities,", "getTerminalInfo as info2, getTerminalCapabilities as caps3,")
      .replace('import { env } from', 'import { env as env4 } from')
      .replaceAll("getTerminalInfo()", "info2()");
    const t = rtree(aliased);
    await patch71.apply(t);
    const s = t.read("vendor/ink/screen-renderer.js");
    expect(s).toContain(OUTPUT(POS, "caps3", "env4"));
    expect(s).toContain("cell: info2().cellPixels,");
  });
  test("a renderer without placeIterm's call, the drain after it, or the capability helpers is an AnchorMissing", async () => {
    const without = [
      RENDERER.replace("this.terminalImages.placeIterm(", "this.terminalImages.placeImages("),
      RENDERER.replace("let imageOutput = this.terminalImages.drain();\n    if", "let imageOutput = this.terminalImages.take();\n    if"),
      RENDERER.replace(", getTerminalCapabilities,", ","),
      RENDERER.replace('import { env } from "../../platform/host-info.js";\n', ""),
      RENDERER.replace("this.log.scrolledOutRowsOf(renderedFrame)", "this.log.rowsOutOf(renderedFrame)"),
      // the cell query a background session's cat asks with, and the querier it goes through
      RENDERER.replace("querier.send(createCellSizeQuery())", "querier.send(createModeQuery(1016))"),
      RENDERER.replace("this.appRef.current?.querier", "this.appRef.current?.asker"),
    ];
    for (const text of without) await expect(patch71.apply(rtree(text))).rejects.toBeInstanceOf(AnchorMissing);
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
