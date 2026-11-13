// The text cat: the mascot's art in cells, for terminals that can't show kitty graphics (tmux, and
// wherever upstream's probe says no). The keeper's cat, in desktop pixels, goes to the nearest
// cell of this window's grid (cellCat) and is drawn into the renderer's frame by screen-view.js.
//
// The cat only ever goes on blank cells: if any of its cells would cover something, it isn't
// drawn that frame. Its effects and the yarn go on whichever of their cells are blank. The
// renderer copies unchanged regions from the last frame, cat included, so each frame starts by
// putting back the cells drawn last time (where they are still the cat's).
//
// screen: { width, height, at(x, y) -> { char, width }, blank(x, y), set(x, y, cell) }.
// This file imports nothing: the renderer imports it through screen-view.js.

const MASCOT_WIDTH = 9; // the text cat, in cells
const MASCOT_HEIGHT = 3;
const PROPS = { yarn: "◉" };

// The keeper's cat message in this window's cells, or null: { x, y, pose, facing,
// effects: [{ glyph, x, y }], props: [{ kind, x, y }] }, x being the cat's first column and y the
// row its feet are on. The cat's box and the yarn snap to the nearest cell lines (the feet stand
// in the row above the line, lifted by a hop); an effect goes in the cell its corner is in.
export function cellCat(cat, grid) {
  if (!cat || !grid) return null;
  const { w, h } = grid.cell;
  const col = (x) => Math.round((x - grid.x) / w);
  const feet = (y) => Math.round((y - grid.y) / h) - 1;
  return {
    x: col(cat.x),
    y: feet(cat.y - Math.max(0, cat.rise ?? 0)), // lifted by a hop; never lowered by a frame that hangs under the line
    pose: cat.pose,
    facing: cat.facing,
    effects: (cat.effects ?? []).map((e) => ({ glyph: e.glyph, x: Math.floor((e.x - grid.x) / w), y: Math.floor((e.y - grid.y) / h) })),
    props: (cat.props ?? []).map((p) => ({ kind: p.kind, x: col(p.x), y: feet(p.y) })),
  };
}

// The cells of a cat in cells, placed: [{ x, y, ch, kind: body|face|effect|yarn, sx, sy, glyph }].
// sprite(pose, facing) -> MASCOT_HEIGHT rows of MASCOT_WIDTH { ch, face } cells.
export function catCells(render, sprite) {
  const out = [];
  const top = render.y - (MASCOT_HEIGHT - 1);
  for (const p of render.props ?? []) if (PROPS[p.kind]) out.push({ x: p.x, y: p.y, ch: PROPS[p.kind], kind: p.kind });
  const cells = sprite(render.pose, render.facing);
  for (let sy = 0; sy < MASCOT_HEIGHT; sy++)
    for (let sx = 0; sx < MASCOT_WIDTH; sx++) {
      const c = cells[sy][sx];
      if (c.face || c.ch !== " ") out.push({ x: render.x + sx, y: top + sy, ch: c.ch, kind: c.face ? "face" : "body", sx, sy });
    }
  for (const e of render.effects ?? []) [...String(e.glyph)].forEach((ch, i) => out.push({ x: e.x + i, y: e.y, ch, kind: "effect", glyph: e.glyph }));
  return out;
}

const inside = (s, x, y) => x >= 0 && y >= 0 && x < s.width && y < s.height;
const isCat = (c) => c.kind === "body" || c.kind === "face";

// Draws `cells` where the screen is blank; the cat itself only if every cell of it on the screen is
// blank (part of it may be off the screen, walking out).
// look: { styleOf(cell) -> styleId }. -> what was written: [{ x, y, char, kind, styleId }]
export function paintCat(screen, cells, look) {
  if (!cells.filter(isCat).every((c) => !inside(screen, c.x, c.y) || screen.blank(c.x, c.y))) return [];
  const written = [];
  // props behind the cat, the cat, then effects in front
  const order = [...cells.filter((c) => !isCat(c) && c.kind !== "effect"), ...cells.filter(isCat), ...cells.filter((c) => c.kind === "effect")];
  const taken = new Set();
  for (const c of order) {
    const key = c.y * 65536 + c.x;
    if (taken.has(key) || !inside(screen, c.x, c.y) || !screen.blank(c.x, c.y)) continue;
    taken.add(key);
    const styleId = look.styleOf(c);
    screen.set(c.x, c.y, { char: c.ch, width: 0, styleId });
    written.push({ x: c.x, y: c.y, char: c.ch, kind: c.kind, styleId });
  }
  return written;
}

// Puts back blank cells where `written` still shows what was drawn there.
export function eraseCat(screen, written, look) {
  for (const w of written) {
    if (!inside(screen, w.x, w.y)) continue;
    const cur = screen.at(w.x, w.y);
    if (cur.char === w.char && (cur.styleId === undefined || cur.styleId === w.styleId)) screen.set(w.x, w.y, { char: " ", width: 0, styleId: look.blankStyle });
  }
}

// Whether (col, row) is on the cat: inside the box its drawn cells span.
export function hitTest(written, col, row) {
  const cat = written.filter(isCat);
  if (!cat.length) return false;
  const xs = cat.map((c) => c.x), ys = cat.map((c) => c.y);
  return col >= Math.min(...xs) && col <= Math.max(...xs) && row >= Math.min(...ys) && row <= Math.max(...ys);
}

// What a click at (col, row) is to the cat: "cat", "yarn", "spot" (blank space) or null (text).
export function catClickKind(written, col, row, isBlank) {
  if (hitTest(written, col, row)) return "cat";
  if (written.some((w) => w.kind === "yarn" && w.y === row && Math.abs(w.x - col) <= 1)) return "yarn";
  return isBlank ? "spot" : null;
}
