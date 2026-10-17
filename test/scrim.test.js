// The scrim behind dialogs (meow-scrim.js): how it fades a finished frame, against a style pool
// and screen shaped like the renderer's.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
// src/ is the installed build's tree: until a build with the scrim is installed it lacks it
const present = fs.existsSync(`${SRC}/meow-scrim.js`);
const suite = present ? describe : describe.skip;
const { scrimFrame, scrimFrameStart, _setScrimTarget } = present ? await import(`${SRC}/meow-scrim.js`) : {};

suite("the scrim", () => {
  // a style pool and screen with the renderer's shapes: tokens {type, code, endCode}; cells by index
  function pool() {
    const styles = [[]], ids = new Map([["", 0]]);
    return {
      generation: 0,
      get: (id) => styles[id >>> 1] ?? [],
      intern(tokens) {
        const key = tokens.map((t) => t.code).join("\0");
        if (!ids.has(key)) { ids.set(key, styles.length << 1); styles.push(tokens); }
        return ids.get(key);
      },
    };
  }
  const FG = (r, g, b) => ({ type: "ansi", code: `\x1b[38;2;${r};${g};${b}m`, endCode: "\x1b[39m" });
  const BG = { type: "ansi", code: "\x1b[48;2;9;9;9m", endCode: "\x1b[49m" };
  const BOLD = { type: "ansi", code: "\x1b[1m", endCode: "\x1b[22m" };
  function screen(p, rows, width, style) {
    const cells = Array.from({ length: rows * width }, () => ({ char: "x", styleId: style }));
    return { width, height: rows, cells, damage: null };
  }
  const cellAt = (s, i) => s.cells[i];
  const setStyle = (s, x, y, id) => { s.cells[y * s.width + x].styleId = id; };
  // an Ink element 2 rows tall at row 3, inside a parent at row 1
  const node = { yogaNode: { getComputedTop: () => 2, getComputedHeight: () => 2 }, parentNode: { yogaNode: { getComputedTop: () => 1 }, parentNode: null } };

  test("fades every visible row but the dialog's, drops backgrounds and bold, then lets go", () => {
    const p = pool();
    const style = p.intern([FG(200, 100, 0), BG, BOLD]);
    const s = screen(p, 6, 3, style);
    _setScrimTarget(node, { text: { r: 250, g: 250, b: 250 }, subtle: { r: 0, g: 0, b: 0 } });
    expect(scrimFrameStart()).toBe(true);
    scrimFrame(s, p, cellAt, setStyle, 10);
    const faded = s.cells[0].styleId;
    expect(p.get(faded).map((t) => t.code)).toEqual(["\x1b[38;2;76;38;0m"]); // 38% of the colour, no bg, no bold
    expect(s.cells[3 * 3].styleId).toBe(style); // the dialog's rows (3 and 4) keep theirs
    expect(s.cells[4 * 3].styleId).toBe(style);
    expect(s.cells[5 * 3].styleId).toBe(faded);
    expect(s.damage).toEqual({ x: 0, y: 0, width: 3, height: 6 });
    // closed: one more frame repaints everything, then the scrim is out of the way
    _setScrimTarget(null);
    expect(scrimFrameStart()).toBe(true);
    const next = screen(p, 6, 3, style);
    scrimFrame(next, p, cellAt, setStyle, 10);
    expect(next.cells[0].styleId).toBe(style);
    expect(next.damage).not.toBe(null);
    expect(scrimFrameStart()).toBe(false);
  });

  test("rows already scrolled out of the terminal are left alone", () => {
    const p = pool();
    const style = p.intern([FG(200, 100, 0)]);
    const s = screen(p, 20, 2, style);
    _setScrimTarget({ ...node, yogaNode: { getComputedTop: () => 17, getComputedHeight: () => 2 } }, null);
    scrimFrame(s, p, cellAt, setStyle, 8); // viewport: the last 7 rows (13..19)
    expect(s.cells[12 * 2].styleId).toBe(style);
    expect(s.cells[13 * 2].styleId).not.toBe(style);
    // without the theme's colours (no truecolor) the terminal's own faint does the fading
    expect(p.get(s.cells[13 * 2].styleId).map((t) => t.code)).toEqual(["\x1b[38;2;200;100;0m", "\x1b[2m"]);
    _setScrimTarget(null);
    scrimFrame(screen(p, 1, 1, 0), p, cellAt, setStyle, 8);
  });
});
