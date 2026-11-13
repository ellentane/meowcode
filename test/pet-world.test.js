// The cat's surfaces in desktop pixels (meow-pet/world.js): ledges found in a frame of cells, a
// window's text grid placed on the desktop, a room per window and the neighbours the cat can hop
// to. Uses the recording of two kitty windows side by side (127x73 cells of 10x21.1 px).
// Imports the generated tree (MEOWCODE_SRC=...).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/world.js`);
const suite = present ? describe : describe.skip;
const { scanLedges, scrollShift, gridOf, roomOf, neighbors, stacked, surfaceBelow, localWorld, toLocal, toDesktop } = present ? await import(`${SRC}/meow-pet/world.js`) : {};

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/hypr-clients-two-kitty.json", import.meta.url), "utf8"));
const [winA, winB] = fixture;
const layout = { columns: 127, rows: 73, cell: { w: 10, h: 21.1 } };

// a frame from rows of text: a space is blank
const frame = (rows) => ({ width: rows[0].length, height: rows.length, blank: (x, y) => rows[y][x] === " " });

suite("scanLedges", () => {
  test("a text block's top row is a ledge, the rows under it aren't", () => {
    const screen = frame(["                    ", "                    ", "  ##############    ", "  ##############    ", "  ##############    "]);
    expect(scanLedges(screen, { minCols: 4 })).toEqual([{ c0: 2, c1: 15, row: 2 }]);
  });
  test("a ledge needs the blank row above across its whole width", () => {
    const screen = frame(["                    ", "      #             ", "####################", "                    "]);
    // the mark on row 1 splits the block under it into two parts, and the mark has no room itself
    expect(scanLedges(screen, { minCols: 5 })).toEqual([
      { c0: 0, c1: 5, row: 2 },
      { c0: 7, c1: 19, row: 2 },
    ]);
    expect(scanLedges(screen, { minCols: 8 })).toEqual([{ c0: 7, c1: 19, row: 2 }]);
    expect(scanLedges(screen, { minCols: 14 })).toEqual([]);
  });
  test("narrower than minCols is no ledge", () => {
    const screen = frame(["            ", "            ", "  #####     "]);
    expect(scanLedges(screen, { minCols: 5 })).toEqual([{ c0: 2, c1: 6, row: 2 }]);
    expect(scanLedges(screen, { minCols: 6 })).toEqual([]);
  });
  test("three blank cells split a run of text in two, two do not", () => {
    const screen = frame(["                    ", "                    ", "####   ####  #######"]);
    expect(scanLedges(screen, { minCols: 3 })).toEqual([
      { c0: 0, c1: 3, row: 2 },
      { c0: 7, c1: 19, row: 2 },
    ]);
  });
  test("keep-out rows hold no ledge", () => {
    const screen = frame(["            ", "            ", "  ########  ", "            ", "            ", "  ########  "]);
    expect(scanLedges(screen, { minCols: 4 }).map((l) => l.row)).toEqual([2, 5]);
    expect(scanLedges(screen, { minCols: 4, keepOut: [{ y0: 5, y1: 5 }] }).map((l) => l.row)).toEqual([2]);
    expect(scanLedges(screen, { minCols: 4, keepOut: [{ y0: 2, y1: 5 }] })).toEqual([]);
  });
  test("a block on the first row has no blank row above it", () => {
    expect(scanLedges(frame(["########", "        "]), { minCols: 2 })).toEqual([]);
  });
});

suite("scrollShift", () => {
  const frameA = Int32Array.from({ length: 20 }, (_, i) => 1000 + i * 7);
  test("finds content moved up 3 rows", () => {
    const next = Int32Array.from({ length: 20 }, (_, i) => (i + 3 < 20 ? frameA[i + 3] : 5000 + i));
    expect(scrollShift(frameA, next)).toBe(3);
  });
  test("returns 0 for unrelated frames", () => {
    const next = Int32Array.from({ length: 20 }, (_, i) => 9000 + i * 13);
    expect(scrollShift(frameA, next)).toBe(0);
  });
  test("a frame that did not move is no shift", () => {
    expect(scrollShift(frameA, frameA)).toBe(0);
  });
  // a mostly blank frame: every blank row has the same fingerprint, so it matches at any shift
  const sparse = (text, at) => Int32Array.from({ length: 20 }, (_, i) => (i >= at && i < at + text.length ? text[i - at] : 0));
  const words = [11, 22, 33, 44, 55];
  test("an all-blank frame against itself is no shift", () => {
    expect(scrollShift(new Int32Array(20), new Int32Array(20))).toBe(0);
  });
  test("a mostly blank frame that did not move is no shift", () => {
    expect(scrollShift(sparse(words, 8), sparse(words, 8))).toBe(0);
  });
  test("five text rows in a mostly blank frame moved up 2", () => {
    expect(scrollShift(sparse(words, 8), sparse(words, 6))).toBe(2);
  });
  test("one changed row in a static, mostly blank frame is no shift", () => {
    const next = sparse(words, 8);
    next[3] = 77; // a spinner on a blank row
    expect(scrollShift(sparse(words, 8), next)).toBe(0);
    next[3] = 0;
    next[10] = 78; // a spinner on a text row
    expect(scrollShift(sparse(words, 8), next)).toBe(0);
  });
  test("a heavily changed frame with three rows surviving is no scroll", () => {
    const prev = Int32Array.from({ length: 20 }, (_, i) => 100 + i);
    const next = Int32Array.from({ length: 20 }, (_, i) => (i === 0 || i === 1 || i === 2 ? prev[i + 3] : 900 + i));
    expect(scrollShift(prev, next)).toBe(0);
  });
  test("fewer than three text rows in common is too little to call a scroll", () => {
    expect(scrollShift(sparse([11, 22], 8), sparse([11, 22], 6))).toBe(0);
  });
});

suite("gridOf", () => {
  test("centres kitty's padding and applies the monitor scale", () => {
    // 1269 px over 127 cells of 10 is 1270: the padding is floor(-1 / 2), and the height's is floor(2.7 / 2)
    expect(gridOf(winA, 1, layout)).toEqual({ x: 5, y: 52, cols: 127, rows: 73, cell: { w: 10, h: 21.1 } });
    // at 1.5 the window is 1903.5 x 2314.5 physical px from (9, 76.5); kitty's cells are 14 x 31 there
    expect(gridOf(winA, 1.5, { columns: 127, rows: 73, cell: { w: 14, h: 31 } })).toEqual({ x: 71, y: 101.5, cols: 127, rows: 73, cell: { w: 14, h: 31 } });
  });
});

suite("roomOf", () => {
  const grid = { x: 100, y: 50, cols: 80, rows: 24, cell: { w: 10, h: 20 } };
  test("turns cell ledges into desktop pixels", () => {
    const room = roomOf({ id: "a", grid, ledges: [{ c0: 2, c1: 11, row: 5 }] });
    expect(room).toEqual({
      id: "a",
      x0: 100,
      x1: 899,
      top: 50,
      bottom: 530,
      platforms: [
        { x0: 100, x1: 899, y: 530 },
        { x0: 120, x1: 219, y: 150 },
      ],
    });
  });
  test("a room without ledges is its floor", () => {
    expect(roomOf({ id: "a", grid, ledges: [] }).platforms).toEqual([{ x0: 100, x1: 899, y: 530 }]);
  });
  test("Final review C1: a frame shorter than the terminal puts the floor under its last row", () => {
    // the default renderer draws rows 0-9: the floor is the top of row 10
    const room = roomOf({ id: "a", grid, ledges: [{ c0: 2, c1: 11, row: 5 }], floor: 10 });
    expect(room.bottom).toBe(250);
    expect(room.platforms[0]).toEqual({ x0: 100, x1: 899, y: 250 });
    expect(localWorld(room, { left: null, right: null }).height).toBe(200);
    // a floor past the grid, or none, is the grid's bottom
    expect(roomOf({ id: "a", grid, ledges: [], floor: 40 }).bottom).toBe(530);
    expect(roomOf({ id: "a", grid, ledges: [], floor: null }).bottom).toBe(530);
  });
});

suite("surfaceBelow", () => {
  const room = { x0: 0, x1: 199, top: 0, bottom: 300, platforms: [{ x0: 0, x1: 199, y: 300 }, { x0: 50, x1: 99, y: 200 }, { x0: 60, x1: 80, y: 120 }] };
  test("is the highest platform at or under y in that column", () => {
    expect(surfaceBelow(room, 70, 0)).toBe(120);
    expect(surfaceBelow(room, 70, 121)).toBe(200);
    expect(surfaceBelow(room, 70, 200)).toBe(200);
    expect(surfaceBelow(room, 10, 0)).toBe(300);
    expect(surfaceBelow(room, 10, 301)).toBe(null);
    expect(surfaceBelow(room, 250, 0)).toBe(null);
  });
});

suite("neighbors", () => {
  const room = (client, id, ledges = []) => roomOf({ id, grid: gridOf(client, 1, layout), ledges });
  const pair = () => {
    const [a, b] = [room(winA, "a"), room(winB, "b")];
    return { a, b, footY: a.bottom };
  };

  test("the fixture's two windows are neighbours both ways", () => {
    const { a, b, footY } = pair();
    // gap: the px between the two texts, the same from either side
    const gap = b.x0 - (a.x1 + 1);
    expect(gap).toBe(9);
    expect(neighbors([a, b], a, footY)).toEqual({ left: null, right: { id: "b", land: b.bottom, gap } });
    expect(neighbors([a, b], b, footY)).toEqual({ left: { id: "a", land: a.bottom, gap }, right: null });
  });
  test("a window whose floor is up to 64 px higher is hopped to; higher than that it is climbed to, up the side", () => {
    const { a, b, footY } = pair();
    const higher = (dy) => ({ ...b, top: b.top - dy, bottom: b.bottom - dy, platforms: b.platforms.map((p) => ({ ...p, y: p.y - dy })) });
    expect(neighbors([a, higher(30)], a, footY).right).toEqual({ id: "b", land: footY - 30, gap: 9 });
    expect(neighbors([a, higher(64)], a, footY).right).toEqual({ id: "b", land: footY - 64, gap: 9 });
    expect(neighbors([a, higher(65)], a, footY).right).toEqual({ id: "b", land: footY - 65, gap: 9, climb: true });
    expect(neighbors([a, higher(200)], a, footY).right).toEqual({ id: "b", land: footY - 200, gap: 9, climb: true });
    // and back down it is a drop, on foot
    expect(neighbors([a, higher(200)], higher(200), footY - 200).left).toEqual({ id: "a", land: footY, gap: 9 });
  });
  test("a climb goes to the nearest surface above (the floor), and needs two cats' height of window over it on both sides", () => {
    const left = { id: "l", x0: 0, x1: 999, top: 0, bottom: 800, platforms: [{ x0: 0, x1: 999, y: 800 }] };
    const right = (top, ...ys) => ({ id: "r", x0: 1005, x1: 1999, top, bottom: 500, platforms: [{ x0: 1005, x1: 1999, y: 500 }, ...ys.map((y) => ({ x0: 1005, x1: 1100, y }))] });
    expect(neighbors([left, right(0)], left, 800).right).toEqual({ id: "r", land: 500, gap: 5, climb: true });
    // its floor, not a ledge further up
    expect(neighbors([left, right(0, 300)], left, 800).right).toEqual({ id: "r", land: 500, gap: 5, climb: true });
    // no room over the land for the cat and its leap: in the other window, or in this one
    expect(neighbors([left, right(500 - 127)], left, 800).right).toBe(null);
    expect(neighbors([left, right(500 - 128)], left, 800).right).toMatchObject({ land: 500, climb: true });
    expect(neighbors([{ ...left, top: 500 - 127 }, right(0)], { ...left, top: 500 - 127 }, 800).right).toBe(null);
  });
  test("a window reached on foot comes before one that has to be climbed to", () => {
    const here = { id: "c", x0: 1005, x1: 1999, top: 0, bottom: 1500, platforms: [{ x0: 1005, x1: 1999, y: 1500 }] };
    const high = { id: "a", x0: 0, x1: 999, top: 0, bottom: 700, platforms: [{ x0: 0, x1: 999, y: 700 }] };
    const low = { id: "b", x0: 0, x1: 999, top: 760, bottom: 1500, platforms: [{ x0: 0, x1: 999, y: 1500 }] };
    for (const rooms of [[here, high, low], [here, low, high]]) expect(neighbors(rooms, here, 1500).left).toEqual({ id: "b", land: 1500, gap: 5 });
    expect(neighbors([here, high], here, 1500).left).toEqual({ id: "a", land: 700, gap: 5, climb: true });
  });
  test("a window that starts below the cat's feet is not reached", () => {
    const { a, b, footY } = pair();
    const lower = { ...b, top: footY, bottom: footY + 500, platforms: [{ x0: b.x0, x1: b.x1, y: footY + 500 }] };
    expect(neighbors([a, lower], a, footY).right).toBe(null);
  });
  test("a window lower than the cat is reached by dropping, as long as it spans the cat's height", () => {
    const { a, b } = pair();
    const lower = { ...b, top: b.top + 400, bottom: b.bottom + 400, platforms: b.platforms.map((p) => ({ ...p, y: p.y + 400 })) };
    expect(neighbors([a, lower], a, lower.top + 1).right).toEqual({ id: "b", land: lower.bottom, gap: 9 });
    expect(neighbors([a, lower], a, lower.top).right).toBe(null);
  });
  test("a gap over 40 px is a wall", () => {
    const { a, b, footY } = pair();
    const far = (dx) => ({ ...b, x0: b.x0 + dx, x1: b.x1 + dx, platforms: b.platforms.map((p) => ({ ...p, x0: p.x0 + dx, x1: p.x1 + dx })) });
    const gap = b.x0 - (a.x1 + 1);
    expect(neighbors([a, far(40 - gap)], a, footY).right).not.toBe(null);
    expect(neighbors([a, far(41 - gap)], a, footY).right).toBe(null);
  });
  test("touching windows are neighbours both ways though their grids overlap by a pixel", () => {
    const touching = { ...winB, at: [winA.at[0] + winA.size[0], winB.at[1]] };
    const [a, b] = [roomOf({ id: "a", grid: gridOf(winA, 1, layout), ledges: [] }), roomOf({ id: "b", grid: gridOf(touching, 1, layout), ledges: [] })];
    expect(b.x0 - (a.x1 + 1)).toBe(-1);
    expect(neighbors([a, b], a, a.bottom).right).toEqual({ id: "b", land: b.bottom, gap: 0 });
    expect(neighbors([a, b], b, b.bottom).left).toEqual({ id: "a", land: a.bottom, gap: 0 });
  });
  // the live desktop this was found on: kitty's window_margin_width 21.75 (29 px) around the text,
  // Hyprland's gaps between the windows: the windows are 10 px apart, their text 73 px
  test("windows are neighbours by the gap between the windows, not between their text", () => {
    const cell = { w: 9, h: 20 };
    const lower = { at: [6, 828], size: [1269, 766] };
    const right = { at: [1285, 51], size: [1269, 1543] };
    const frameOf = (w) => ({ x0: w.at[0], x1: w.at[0] + w.size[0] - 1 });
    const make = (w, id, rows, frame) => roomOf({ id, grid: gridOf(w, 1, { columns: 134, rows, cell }), ledges: [], ...(frame ? { frame: frameOf(w) } : {}) });
    const [a, b] = [make(lower, "a", 35, true), make(right, "b", 74, true)];
    expect(b.x0 - (a.x1 + 1)).toBe(73);
    expect(neighbors([a, b], a, a.bottom).right).toEqual({ id: "b", land: b.bottom, gap: 73 });
    expect(neighbors([a, b], b, b.bottom).left).toEqual({ id: "a", land: a.bottom, gap: 73 });
    // without the windows' frames it is the text: a wall
    const [c, d] = [make(lower, "a", 35, false), make(right, "b", 74, false)];
    expect(neighbors([c, d], c, c.bottom).right).toBe(null);
    // and frames further apart than 40 px are one
    const away = { ...right, at: [right.at[0] + 31, right.at[1]] };
    expect(neighbors([a, make(away, "b", 74, true)], a, a.bottom).right).toBe(null);
  });
  test("a window overlapping the side by more than 4 px is not a neighbour on it", () => {
    const { a, b, footY } = pair();
    const gap = b.x0 - (a.x1 + 1);
    const over = (dx) => ({ ...b, x0: b.x0 + dx, x1: b.x1 + dx, platforms: b.platforms.map((p) => ({ ...p, x0: p.x0 + dx, x1: p.x1 + dx })) });
    expect(neighbors([a, over(-gap - 4)], a, footY).right).not.toBe(null);
    expect(neighbors([a, over(-gap - 5)], a, footY).right).toBe(null);
  });
  test("it lands on the highest surface up to a cat's height above the feet", () => {
    const left = { id: "l", x0: 0, x1: 999, top: 0, bottom: 500, platforms: [{ x0: 0, x1: 999, y: 500 }] };
    const right = (...ys) => ({ id: "r", x0: 1005, x1: 1999, top: 0, bottom: 500, platforms: [{ x0: 1005, x1: 1999, y: 500 }, ...ys.map((y) => ({ x0: 1005, x1: 1100, y }))] });
    expect(neighbors([left, right(436)], left, 500).right.land).toBe(436);
    expect(neighbors([left, right(435)], left, 500).right.land).toBe(500);
    expect(neighbors([left, right(436, 470)], left, 500).right.land).toBe(436);
    // a ledge only past the first 32 px doesn't count
    const past = right();
    past.platforms.push({ x0: 1037, x1: 1100, y: 450 });
    expect(neighbors([left, past], left, 500).right.land).toBe(500);
    past.platforms[1].x0 = 1036;
    expect(neighbors([left, past], left, 500).right.land).toBe(450);
    // and to the left, the strip is the 32 px nearest the side
    const ledged = { ...left, platforms: [...left.platforms, { x0: 900, x1: 967, y: 450 }] };
    expect(neighbors([ledged, right()], right(), 500).left.land).toBe(500);
    ledged.platforms[1].x1 = 968;
    expect(neighbors([ledged, right()], right(), 500).left.land).toBe(450);
  });
  test("a room is not its own neighbour", () => {
    const { a, footY } = pair();
    expect(neighbors([a], a, footY)).toEqual({ left: null, right: null });
  });
});

suite("localWorld", () => {
  const build = () => roomOf({ id: "a", grid: { x: 100, y: 50, cols: 80, rows: 24, cell: { w: 10, h: 20 } }, ledges: [{ c0: 2, c1: 11, row: 5 }] });
  test("is the room in its own pixels", () => {
    const room = build();
    const world = localWorld(room, { left: null, right: { land: 480 } });
    expect(world).toEqual({
      width: 800,
      height: 480,
      platforms: [
        { x0: 0, x1: 799, y: 480 },
        { x0: 20, x1: 119, y: 100 },
      ],
      exits: { left: null, right: { land: 480 } },
      props: [],
    });
  });
  test("round-trips with toDesktop", () => {
    const room = build();
    const world = localWorld(room, { left: null, right: null });
    const back = world.platforms.map((p) => ({ x0: toDesktop(room, { x: p.x0, y: p.y }).x, x1: toDesktop(room, { x: p.x1, y: p.y }).x, y: toDesktop(room, { x: p.x0, y: p.y }).y }));
    expect(back).toEqual(room.platforms);
    const p = { x: 345, y: 211 };
    expect(toDesktop(room, toLocal(room, p))).toEqual(p);
    expect(toLocal(room, { x: 100, y: 50 })).toEqual({ x: 0, y: 0 });
  });
});

// the live desktop: four kitty windows in a 2x2 grid, 10 px apart, 29 px of margin round the text;
// the top-right one isn't Meowcode (no room)
suite("stacked", () => {
  const cell = { w: 9, h: 20 };
  const win = { tl: { at: [6, 51], size: [1269, 767] }, bl: { at: [6, 828], size: [1269, 766] }, br: { at: [1285, 828], size: [1269, 766] } };
  const frameOf = (w) => ({ x0: w.at[0], x1: w.at[0] + w.size[0] - 1, y0: w.at[1], y1: w.at[1] + w.size[1] - 1 });
  const make = (id, w = win[id]) => roomOf({ id, grid: gridOf(w, 1, { columns: 134, rows: 35, cell }), ledges: [], frame: frameOf(w) });
  const rooms = () => ["tl", "bl", "br"].map((id) => make(id));

  test("a window right under another is below it, and that one above it, over the span both texts share", () => {
    const [tl, bl, br] = rooms();
    // the middle can go where the whole cat is over both texts
    expect(stacked([tl, bl, br], tl)).toEqual({ up: null, down: { id: "bl", x0: tl.x0 + 32, x1: tl.x1 - 31 } });
    expect(stacked([tl, bl, br], bl)).toEqual({ up: { id: "tl", x0: bl.x0 + 32, x1: bl.x1 - 31 }, down: null });
    // nothing that is a room above the bottom-right one
    expect(stacked([tl, bl, br], br)).toEqual({ up: null, down: null });
  });

  test("windows further apart than 40 px, or sharing less than a cat's width, are not stacked", () => {
    const tl = make("tl");
    const far = make("bl", { at: [6, 828 + 31], size: [1269, 766] });
    expect(stacked([tl, far], tl).down).toBe(null);
    const aside = make("bl", { at: [6 + 1269 - 60, 828], size: [1269, 766] });
    expect(stacked([tl, aside], tl).down).toBe(null);
    const partly = make("bl", { at: [6 + 600, 828], size: [1269, 766] });
    expect(stacked([tl, partly], tl).down).toEqual({ id: "bl", x0: partly.x0 + 32, x1: tl.x1 - 31 });
  });

  test("without the windows' frames (no Hyprland) nothing is stacked", () => {
    const a = roomOf({ id: "a", grid: gridOf(win.tl, 1, { columns: 134, rows: 35, cell }), ledges: [] });
    const b = roomOf({ id: "b", grid: gridOf(win.bl, 1, { columns: 134, rows: 35, cell }), ledges: [] });
    expect(stacked([a, b], a)).toEqual({ up: null, down: null });
  });

  test("the room's own pixels carry the ways up and down", () => {
    const [tl, bl] = rooms();
    const w = localWorld(bl, { left: null, right: null, up: { x0: bl.x0 + 32 - bl.x0, x1: bl.x1 - 32 - bl.x0 }, down: null });
    expect(w.exits.up).toEqual({ x0: 32, x1: bl.x1 - bl.x0 - 32 });
  });
});
