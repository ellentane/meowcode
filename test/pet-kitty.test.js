// Drawing the cat with kitty graphics (meow-pet/kitty-view.js): uploading frames once, placing them
// at pixel offsets inside this window's grid, cropping, swapping and clearing. Runs against a fake
// image allocator and a fake cursor positioner. Imports the generated tree (MEOWCODE_SRC=<the
// customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { inflateSync } from "node:zlib";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/kitty-view.js`);
const suite = present ? describe : describe.skip;
const { createKittyView, uploadSeq, placeSeq, deleteSeq } = present ? await import(`${SRC}/meow-pet/kitty-view.js`) : {};
const { palette, place, foot, paint, frame } = present ? await import(`${SRC}/meow-pet/neko.js`) : {};

const pal = () => palette({ meow_body: "rgb(226,112,214)" });
const grid = { x: 100, y: 50, cols: 40, rows: 20, cell: { w: 10, h: 20 } };
const pos = (c, r) => `\x1b[${r + 1};${c + 1}H`;

// an allocator that records what the view asks of it; transmit keeps the function so a retransmit
// can be replayed
function fakeImages() {
  const log = { allocated: [], freed: [], transmits: [], fns: new Map(), refused: new Map() };
  let next = 1000;
  return {
    log,
    allocate(n, onRefused) {
      const id = next++;
      log.allocated.push({ id, n });
      log.refused.set(id, onRefused);
      return id;
    },
    transmit(id, fn) {
      log.fns.set(id, fn);
      log.transmits.push({ id, seq: fn(id) });
      return true;
    },
    free(id) {
      log.freed.push(id);
    },
  };
}

// the cat as the keeper sends it, standing on E1 with its box starting at x
const cat = (over = {}) => ({ type: "cat", seq: 1, room: "a", x: 140, y: 250, name: "E1", edits: {}, rise: 0, pose: "walk", facing: "right", effects: [], props: [], dust: [], ...over });

const view = () => {
  const images = fakeImages();
  const v = createKittyView({ images });
  v.setPalette(pal());
  return { images, v };
};

// the placement and delete commands in an output, as { a, i, p, ... } maps in order
const commands = (out) =>
  [...out.matchAll(/\x1b_G([^;\x1b]*)\x1b\\/g)].map((m) => Object.fromEntries(m[1].split(",").map((kv) => kv.split("="))));
const placements = (out) => commands(out).filter((c) => c.a === "p");
const deletes = (out) => commands(out).filter((c) => c.a === "d");

suite("the escape formats", () => {
  test("uploadSeq sends zlib-deflated RGBA in one chunk with m=0", () => {
    const img = { w: 2, h: 1, rgba: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) };
    const seq = uploadSeq(7, img);
    const m = /^\x1b_Ga=t,f=32,o=z,s=2,v=1,i=7,q=2,m=0;([^\x1b]*)\x1b\\$/.exec(seq);
    expect(m).not.toBeNull();
    expect([...inflateSync(Buffer.from(m[1], "base64"))]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
  test("chunks are at most 4096 base64 characters and only the last has m=0", () => {
    // random bytes do not deflate, so the payload spans several chunks
    let seed = 12345;
    const rgba = new Uint8Array(20000).map(() => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0), seed >>> 16));
    const seq = uploadSeq(9, { w: 100, h: 50, rgba });
    const chunks = [...seq.matchAll(/\x1b_G([^;]*);([^\x1b]*)\x1b\\/g)];
    expect(chunks.length).toBeGreaterThan(2);
    chunks.forEach((c, i) => {
      expect(c[2].length).toBeLessThanOrEqual(4096);
      if (i < chunks.length - 1) expect(c[2].length).toBe(4096);
      const last = i === chunks.length - 1;
      expect(c[1]).toBe(i === 0 ? `a=t,f=32,o=z,s=100,v=50,i=9,q=2,m=${last ? 0 : 1}` : `m=${last ? 0 : 1}`);
    });
    const data = Buffer.from(chunks.map((c) => c[2]).join(""), "base64");
    expect(inflateSync(data).length).toBe(20000);
  });
  test("placeSeq and deleteSeq", () => {
    expect(placeSeq({ id: 5, pid: 1, X: 3, Y: 4 })).toBe("\x1b_Ga=p,i=5,p=1,X=3,Y=4,z=10,C=1,q=2\x1b\\");
    expect(placeSeq({ id: 5, pid: 2, X: 0, Y: 0, z: 3, src: { x: 6, y: 0, w: 58, h: 68 } })).toBe("\x1b_Ga=p,i=5,p=2,X=0,Y=0,z=3,C=1,q=2,x=6,y=0,w=58,h=68\x1b\\");
    expect(deleteSeq({ id: 5, pid: 1 })).toBe("\x1b_Ga=d,d=i,i=5,p=1,q=2\x1b\\");
  });
});

suite("drawing", () => {
  test("draws nothing without a palette, a cat or a grid", () => {
    const images = fakeImages();
    const v = createKittyView({ images });
    expect(v.draw({ cat: cat(), grid, pos })).toBe("");
    v.setPalette(pal());
    expect(v.draw({ cat: null, grid, pos })).toBe("");
    expect(v.draw({ cat: cat(), grid: null, pos })).toBe("");
    expect(images.log.allocated).toHaveLength(0);
  });

  test("uploads a frame once, then places it", () => {
    const { images, v } = view();
    const first = v.draw({ cat: cat(), grid, pos });
    const second = v.draw({ cat: cat(), grid, pos });
    expect(images.log.transmits).toHaveLength(1);
    expect(images.log.allocated).toEqual([{ id: 1000, n: 0 }]);
    expect(placements(first)).toHaveLength(1);
    expect(placements(second)).toHaveLength(1);
    expect(deletes(second)).toHaveLength(0);
    const expected = uploadSeq(1000, paint(frame("E1", {}), pal(), { air: false, jingle: false }));
    expect(images.log.transmits[0].seq).toBe(expected);
  });

  test("places at the cell with the in-cell offset, saving and restoring the cursor", () => {
    const { v } = view();
    const out = v.draw({ cat: cat({ x: 137, y: 250 }), grid, pos });
    // place() snaps the box to whole sprite pixels
    const at = place("E1", 137, 250, 0);
    const rx = at.x - grid.x, ry = at.y - grid.y;
    const col = Math.floor(rx / 10), row = Math.floor(ry / 20);
    expect(col).toBe(3);
    expect(out).toBe(`\x1b7${pos(col, row)}\x1b_Ga=p,i=1000,p=1,X=${rx - col * 10},Y=${ry - row * 20},z=10,C=1,q=2\x1b\\\x1b8`);
    expect(out).toContain(";4H");
  });

  test("rounds a fractional image position to whole pixels", () => {
    const { v } = view();
    const out = v.draw({ cat: cat({ x: 140 }), grid: { ...grid, x: 100.4, y: 50.4 }, pos });
    const at = place("E1", 140, 250, 0);
    const rx = Math.round(at.x - 100.4), ry = Math.round(at.y - 50.4);
    const [p] = placements(out);
    expect(Number(p.X)).toBe(rx % 10);
    expect(Number(p.Y)).toBe(ry % 20);
  });

  test("a hopping cat is drawn with its shadow narrowed", () => {
    const { images, v } = view();
    v.draw({ cat: cat({ rise: 2 }), grid, pos });
    expect(images.log.transmits[0].seq).toBe(uploadSeq(1000, paint(frame("E1", {}), pal(), { air: true, jingle: false })));
    const [p] = placements(v.draw({ cat: cat({ rise: 2 }), grid, pos }));
    const at = place("E1", 140, 250, 2);
    expect(Number(p.Y)).toBe((at.y - grid.y) % 20);
  });

  test("crops at the left edge and the top row", () => {
    const { v } = view();
    const top = place("E1", 94, 0, 0).y; // the image's top for a foot line of 0
    const y = 44 - top; // puts the image's top 6 px above the grid
    const [p] = placements(v.draw({ cat: cat({ x: 94, y }), grid, pos }));
    expect(p).toMatchObject({ X: "0", Y: "0", x: "6", y: "6", w: "58", h: "62" });
  });

  test("crops at the right edge and the bottom row", () => {
    const { v } = view();
    const small = { ...grid, cols: 10, rows: 5 }; // 100 x 100 px
    const y = 50 + 100 - 8 + (foot("E1") + 1) * 2; // the image starts 8 px above the bottom
    const out = v.draw({ cat: cat({ x: 100 + 80, y }), grid: small, pos });
    const [p] = placements(out);
    expect(p).toMatchObject({ x: "0", y: "0", w: "20", h: "8" });
  });

  test("skips what is entirely outside the grid and what pos refuses", () => {
    const { images, v } = view();
    expect(v.draw({ cat: cat({ x: 4000 }), grid, pos })).toBe("");
    expect(v.draw({ cat: cat(), grid, pos: () => undefined })).toBe("");
    expect(images.log.transmits).toHaveLength(0);
  });

  test("draws effects, a prop and dust each under its own placement id", () => {
    const { images, v } = view();
    const out = v.draw({
      cat: cat({
        effects: [{ glyph: "♥", x: 200, y: 100 }, { glyph: "z", x: 220, y: 100 }],
        props: [{ kind: "yarn", x: 300, y: 200 }],
        dust: [{ x: 150, y: 240 }, { x: 160, y: 240 }],
      }),
      grid,
      pos,
    });
    expect(placements(out).map((c) => Number(c.p))).toEqual([1, 2, 3, 10, 11, 12]);
    // the cat, a heart, a z, the yarn and the dust (one image shared by both specks)
    expect(images.log.transmits).toHaveLength(5);
    // the heart is in the body colour, the z in the subtle one
    const firstPixel = (i) => {
      const rgba = inflateSync(Buffer.from(/;([^\x1b]*)\x1b\\$/.exec(images.log.transmits[i].seq)[1], "base64"));
      const at = rgba.findIndex((v, j) => j % 4 === 3 && v === 255);
      return [...rgba.subarray(at - 3, at)];
    };
    expect(firstPixel(1)).toEqual(pal().body);
    expect(firstPixel(2)).toEqual(pal().subtle);
  });

  test("the yarn stands on the line its y names: its picture's bottom row is just above it", () => {
    const { v } = view();
    // feet line at 200: the 14 px picture's top is 186, 136 px into the grid, row 6 and 16 px down
    const out = v.draw({ cat: cat({ props: [{ kind: "yarn", x: 300, y: 200 }] }), grid, pos });
    expect(out).toMatch(new RegExp(`\\x1b7${pos(20, 6).replace("[", "\\[")}\\x1b_Ga=p,i=\\d+,p=10,X=0,Y=16,`));
  });

  test("paw prints go under their own ids from 20, with or without the cat, in the subtle colour", () => {
    const { images, v } = view();
    const prints = Array.from({ length: 12 }, (_, i) => ({ x: 120 + i * 40, y: 400 }));
    const out = v.draw({ cat: null, grid, pos, prints });
    // ten slots; one image shared by every print
    expect(placements(out).map((c) => Number(c.p))).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    expect(images.log.transmits).toHaveLength(1);
    const rgba = inflateSync(Buffer.from(/;([^\x1b]*)\x1b\\$/.exec(images.log.transmits[0].seq)[1], "base64"));
    const at = rgba.findIndex((p, j) => j % 4 === 3 && p === 255);
    expect([...rgba.subarray(at - 3, at)]).toEqual(pal().subtle);
    // the cat and its prints together keep apart
    expect(placements(v.draw({ cat: cat(), grid, pos, prints: prints.slice(0, 2) })).map((c) => Number(c.p))).toEqual([1, 20, 21]);
  });

  test("a print in place of the cat deletes the cat's placement", () => {
    const { v } = view();
    v.draw({ cat: cat(), grid, pos });
    const out = v.draw({ cat: null, grid, pos, prints: [{ x: 120, y: 400 }] });
    expect(placements(out).map((c) => Number(c.p))).toEqual([20]);
    expect(deletes(out).map((c) => Number(c.p))).toEqual([1]);
  });

  test("an unknown glyph draws nothing", () => {
    const { v } = view();
    const out = v.draw({ cat: cat({ effects: [{ glyph: "?!", x: 200, y: 100 }] }), grid, pos });
    expect(placements(out).map((c) => Number(c.p))).toEqual([1]);
  });

  test("skips an item the allocator refuses, without throwing", () => {
    const images = fakeImages();
    images.transmit = () => false;
    const v = createKittyView({ images });
    v.setPalette(pal());
    expect(v.draw({ cat: cat(), grid, pos })).toBe("");
    expect(images.log.freed).toEqual([1000]);
    const none = createKittyView({ images: { ...fakeImages(), allocate: () => undefined } });
    none.setPalette(pal());
    expect(none.draw({ cat: cat(), grid, pos })).toBe("");
  });
});

suite("swapping and upkeep", () => {
  test("a frame swap places the new image before deleting the old", () => {
    const { v } = view();
    v.draw({ cat: cat({ name: "E1" }), grid, pos });
    const out = v.draw({ cat: cat({ name: "E2" }), grid, pos });
    const cmds = commands(out);
    const place2 = cmds.findIndex((c) => c.a === "p" && c.i === "1001");
    const del = cmds.findIndex((c) => c.a === "d");
    expect(place2).toBeGreaterThanOrEqual(0);
    expect(del).toBeGreaterThan(place2);
    expect(cmds[del]).toMatchObject({ d: "i", i: "1000", p: "1", q: "2" });
  });

  test("a slot that is not drawn any more is deleted", () => {
    const { v } = view();
    v.draw({ cat: cat({ dust: [{ x: 150, y: 240 }] }), grid, pos });
    const out = v.draw({ cat: cat(), grid, pos });
    expect(deletes(out).map((c) => Number(c.p))).toEqual([11]);
    expect(deletes(v.draw({ cat: cat(), grid, pos }))).toHaveLength(0);
  });

  test("the 65th image frees the least recently used", () => {
    const { images, v } = view();
    // tail only matters to the sitting cat, so these are 64 distinct keys of one picture
    for (let i = 0; i < 64; i++) v.draw({ cat: cat({ edits: { tail: i + 3 } }), grid, pos });
    expect(images.log.freed).toEqual([]);
    // the first is used again, so the second is the oldest
    v.draw({ cat: cat({ edits: { tail: 3 } }), grid, pos });
    v.draw({ cat: cat({ edits: { tail: 99 } }), grid, pos });
    expect(images.log.freed).toEqual([1001]);
  });

  test("a palette change frees and re-uploads", () => {
    const { images, v } = view();
    v.draw({ cat: cat(), grid, pos });
    v.setPalette(pal());
    v.draw({ cat: cat(), grid, pos });
    expect(images.log.freed).toEqual([]);
    expect(images.log.transmits).toHaveLength(1);
    v.setPalette(palette({ meow_body: "rgb(10,200,30)" }));
    expect(images.log.freed).toEqual([1000]);
    const out = v.draw({ cat: cat(), grid, pos });
    expect(images.log.transmits).toHaveLength(2);
    expect(images.log.transmits[1].id).toBe(1001);
    expect(placements(out)).toHaveLength(1);
    expect(deletes(out)).toHaveLength(0);
  });

  test("placements come back after the allocator retransmits", () => {
    const { images, v } = view();
    v.draw({ cat: cat(), grid, pos });
    // what the allocator does after a clear or a resize: it calls the stored function again
    const again = images.log.fns.get(1000)(1000);
    expect(again).toBe(images.log.transmits[0].seq);
    expect(placements(v.draw({ cat: cat(), grid, pos }))).toHaveLength(1);
    expect(images.log.transmits).toHaveLength(1);
  });

  test("an image the terminal refused is uploaded again on next use", () => {
    const { images, v } = view();
    v.draw({ cat: cat(), grid, pos });
    images.log.refused.get(1000)("ENOMEM");
    expect(images.log.freed).toEqual([1000]);
    const out = v.draw({ cat: cat(), grid, pos });
    expect(images.log.transmits.map((t) => t.id)).toEqual([1000, 1001]);
    expect(placements(out).map((c) => c.i)).toEqual(["1001"]);
    expect(deletes(out)).toHaveLength(0);
  });

  test("clear deletes everything and is idempotent", () => {
    const { images, v } = view();
    v.draw({ cat: cat({ effects: [{ glyph: "♥", x: 200, y: 100 }] }), grid, pos });
    const out = v.clear();
    expect(deletes(out).map((c) => `${c.i}/${c.p}`).sort()).toEqual(["1000/1", "1001/2"]);
    expect(images.log.freed.sort()).toEqual([1000, 1001]);
    expect(v.clear()).toBe("");
    expect(images.log.freed).toHaveLength(2);
    // and drawing again starts fresh
    v.draw({ cat: cat(), grid, pos });
    expect(images.log.transmits).toHaveLength(3);
  });
});
