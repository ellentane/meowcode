// The cat on the whole screen (meow-pet/screen-view.js): ledges found in the frame, drawing only on
// blank cells, cleaning up after itself, and the mouse. A fake screen stands in for the
// renderer's. Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/screen-view.js`);
const suite = present ? describe : describe.skip;
const { ledges, catCells, paintCat, eraseCat, hitTest, catClickKind, promptKeepOut, catPointer, setScreenRuntime } = present ? await import(`${SRC}/meow-pet/screen-view.js`) : {};
const { rng } = present ? await import(`${SRC}/meow-pet/brain.js`) : {};
const { petSprite } = present ? await import(`${SRC}/meow-pet/sprites.js`) : {};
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

suite("ledges", () => {
  test("a text line with three blank rows above is a ledge", () => {
    const s = screenFrom(["", "", "", "  hello world, this is text  "]);
    expect(ledges(s, [])).toContainEqual({ x0: 2, x1: 26, y: 2 });
  });
  test("text with too little room above, or shorter than the cat, is no ledge", () => {
    expect(ledges(screenFrom(["", "", "   x   x   x   x   x   x   x", "  hello world, this is text  "]), []).filter((l) => l.y === 2)).toEqual([]);
    expect(ledges(screenFrom(["", "", "", "  short"]), [])).toEqual([]);
  });
  test("room above only over part of the text: the ledge is that part", () => {
    const s = screenFrom(["", "                   x", "", "  hello world, this is text plus more"]);
    expect(ledges(s, [])).toContainEqual({ x0: 2, x1: 18, y: 2 });
  });
  test("Review Focus 5: a wide glyph's continuation cell counts as text", () => {
    const s = screenFrom(["", "", "", "猫猫猫猫猫"]);
    expect(ledges(s, [])[0].x1).toBe(9);
  });
  test("a wide glyph above blocks the room over both its cells", () => {
    const s = screenFrom(["", "         猫", "", "  hello world, this is text  "]);
    for (const l of ledges(s, [])) expect(l.x1 < 9 || l.x0 > 10).toBe(true);
  });
  test("the prompt box and cursor line are kept out", () => {
    const s = screenFrom(["", "", "", "  hello world, this is text  ", "", "", "", "  another line of text here"]);
    const all = ledges(s, []);
    expect(all.map((l) => l.y).sort()).toEqual([2, 6]);
    expect(ledges(s, [{ y0: 5, y1: 6 }]).map((l) => l.y)).toEqual([2]);
  });
});

suite("the prompt box", () => {
  test("Review I1: the rows from the prompt box's top rule down are kept out", () => {
    const rule = "─".repeat(40);
    const s = screenFrom(["", "", "", "  hello world, this is text  ", "", "", "", rule, "❯ a", "  b", "  c", "  longer line of text here", rule], 40, 13);
    expect(promptKeepOut(s, 8)).toEqual([{ y0: 7, y1: 12 }]);
    const all = ledges(s, promptKeepOut(s, 8));
    expect(all.map((l) => l.y)).toEqual([2, 6]);
  });
  test("no rule above the cursor: from the cursor row down", () => {
    const s = screenFrom(["", "", "", "text text text text", "❯ x"], 40, 5);
    expect(promptKeepOut(s, 4)).toEqual([{ y0: 4, y1: 4 }]);
    expect(promptKeepOut(s, -1)).toEqual([]);
  });
});

suite("drawing", () => {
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
    const r = render({ y: 3, effects: [{ glyph: "♥", dx: 5, dy: -1, ttl: 1 }, { glyph: "?", dx: 1, dy: -1, ttl: 1 }] });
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
      const spots = ledges(s, []);
      const p = spots.length ? spots[Math.floor(random() * spots.length)] : { x0: 0, x1: 39, y: Math.floor(random() * 12) };
      const x = Math.min(Math.max(p.x0 + Math.floor(random() * Math.max(1, p.x1 - p.x0)) - 4, 0), 31);
      const fx = [{ glyph: "♥", dx: Math.floor(random() * 9), dy: -1, ttl: 1 }];
      const written = paintCat(s, catCells(render({ x, y: p.y, pose: ["sit", "walk1", "sleep", "roll"][n % 4], effects: fx }), n % 2 ? sextant : quadrant), look);
      for (const w of written) {
        const b = before[w.y][w.x];
        expect(b.width === 0 && (b.char === " " || b.char === "")).toBe(true);
      }
    }
  });
});

suite("the mouse", () => {
  test("Review M2: a press that misses the cat forgets an old grab, so a drag-select is not swallowed", () => {
    const calls = [];
    setScreenRuntime({ interact: (...x) => calls.push(x) });
    expect(catPointer("down", 3, 3)).toBe(false);
    expect(catPointer("move", 10, 3)).toBe(false);
    expect(catPointer("up", 10, 3)).toBe(false);
    expect(calls).toEqual([]);
    setScreenRuntime(null);
  });
  test("a click on the cat pets it; on the yarn knocks it along; on blank space it is a spot; on text nothing", () => {
    const s = screenFrom(["", "", "", "  hello world, this is text  "]);
    const r = render({ props: [{ kind: "yarn", x: 20, y: 2 }] });
    const written = paintCat(s, catCells(r, quadrant), look);
    const onCat = written.find((w) => w.kind === "body");
    expect(catClickKind(written, onCat.x, onCat.y, true)).toBe("cat");
    expect(catClickKind(written, 20, 2, true)).toBe("yarn");
    expect(catClickKind(written, 30, 1, true)).toBe("spot");
    expect(catClickKind(written, 5, 3, false)).toBe(null);
  });
  test("hitTest finds the cat by the cells it drew", () => {
    const s = screenFrom(["", "", "", "  hello world, this is text  "]);
    const written = paintCat(s, catCells(render(), quadrant), look);
    expect(hitTest(written, written[0].x, written[0].y)).toBe(true);
    expect(hitTest(written, 39, 0)).toBe(false);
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
