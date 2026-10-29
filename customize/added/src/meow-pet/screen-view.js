// The cat in the renderer, in both renderers. Patch 71 calls in from the renderer's frame loop, so
// the transcript never re-renders for the cat and a cat frame costs no React work.
//
// Each frame, catFrame finds the window's ledges in it (world.js's scanLedges: the top of each
// block of text at least the cat's width, the prompt box kept out) and tells the runtime, with how
// far the frame scrolled. The scan reruns only when a row's content changes. Then the cat is
// drawn one of two ways: with kitty graphics (catOutput returns the escape sequences, written
// after the frame) or as the text cat in the frame's cells (cell-view.js). catOutput says which
// each frame; catFrame runs before it, so it goes by the last frame's answer, the text cat until
// the first.
//
// The mouse: a press on the cat picks it up (a press and release without moving pets it; a drag
// carries it and lets it drop); a click on the yarn knocks it along; a click on blank space is a
// spot it pounces on. Clicks on text are left to the renderer (selection). The kitty cat is hit
// where its frame has a pixel under the cell's centre, the text cat anywhere in its cells' box.

// The renderer imports this file, so it imports nothing heavy: the view hands it the runtime
// (setScreenRuntime) and the sprites and colours (setCatLook).
import { scanLedges, scrollShift } from "./world.js";
import { createKittyView } from "./kitty-view.js";
import { frame, hitMask, place, PIX, SCALE } from "./neko.js";
import { cellCat, catCells, paintCat, eraseCat, hitTest, catClickKind } from "./cell-view.js";

const CAT_PX = 64; // the cat's width in desktop pixels: a ledge is at least this wide
const DEFAULT_CELL = { w: 10, h: 20 }; // until the terminal's cell is known

// The rows of the prompt box, kept out: from its top rule (the nearest row above the cursor that is
// mostly ─) to the bottom of the screen; from the cursor row down when there is no rule.
export function promptKeepOut(screen, cursorRow) {
  if (!(cursorRow >= 0) || cursorRow >= screen.height) return [];
  for (let y = cursorRow - 1; y >= 0 && y >= cursorRow - 12; y--) {
    let rule = 0;
    for (let x = 0; x < screen.width; x++) if (screen.at(x, y).char === "─") rule++;
    if (rule >= screen.width / 2) return [{ y0: y, y1: screen.height - 1 }];
  }
  return [{ y0: cursorRow, y1: screen.height - 1 }];
}

// ---------------------------------------------------------------- colours

const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
// "rgb(r,g,b)" or "ansi:name" -> the SGR parameters for it as a foreground, or null
function sgr(color, bg) {
  const rgb = /rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(color ?? "");
  if (rgb) return `${bg ? 48 : 38};2;${rgb[1]};${rgb[2]};${rgb[3]}`;
  const a = /^ansi:(\w+?)(Bright)?$/.exec(color ?? "");
  const i = a ? ANSI.indexOf(a[1]) : -1;
  if (i < 0) return null;
  return String((a[2] ? 90 : 30) + i + (bg ? 10 : 0));
}

// The cat's looks, set by the view (it knows the theme): sprite(pose, facing), paint(sx, sy) and the
// theme's colours for the eyes, the yarn and the effects, as "rgb(...)" or "ansi:..." strings, for
// the text cat; palette (neko.js's palette(theme)) for the kitty cat.
let look = null;
export function setCatLook(next) {
  look = next;
  styles = new Map();
  try {
    kittyView?.setPalette(look?.palette);
  } catch {
    off = true;
  }
}

let styles = new Map();
let stylesPool = null;
function styleFor(pool, cell) {
  if (pool !== stylesPool || pool.generation !== stylesGen) {
    styles = new Map();
    stylesPool = pool;
    stylesGen = pool.generation;
  }
  const fg =
    cell.kind === "face" ? look.eyes : cell.kind === "body" ? look.paint(cell.sx, cell.sy) : cell.kind === "yarn" ? look.yarn : look.effects?.[cell.glyph] ?? look.effects?.[cell.ch] ?? look.subtle;
  const bg = cell.kind === "face" ? look.paint(cell.sx, cell.sy) : null;
  const key = `${fg}|${bg}`;
  let id = styles.get(key);
  if (id === undefined) {
    const tokens = [];
    const f = sgr(fg, false);
    if (f) tokens.push({ type: "ansi", code: `\x1b[${f}m`, endCode: "\x1b[39m" });
    const b = bg && sgr(bg, true);
    if (b) tokens.push({ type: "ansi", code: `\x1b[${b}m`, endCode: "\x1b[49m" });
    id = pool.intern(tokens);
    styles.set(key, id);
  }
  return id;
}
let stylesGen = -1;

// whether a blank cell shows its style (a background, inverse, a line through or under it)
const PAINTS = ["\x1b[49m", "\x1b[27m", "\x1b[24m", "\x1b[29m", "\x1b[55m"];
let paintsCache = new Map(), paintsPool = null, paintsGen = -1;
function paintsBlank(pool, id) {
  if (pool !== paintsPool || pool.generation !== paintsGen) {
    paintsCache = new Map();
    paintsPool = pool;
    paintsGen = pool.generation;
  }
  let v = paintsCache.get(id);
  if (v === undefined) {
    v = pool.get(id).some((t) => PAINTS.includes(t.endCode));
    paintsCache.set(id, v);
  }
  return v;
}

// ---------------------------------------------------------------- the frame loop

let written = []; // what the last frame drew in cells
let rowHashes = null;
let requestFrame = null;
let unsubscribe = null;
let off = false;
let grab = null; // a press on the cat: { col, row, moved }
let runtime = null;
let kitty = false; // the last catOutput drew the kitty cat
let kittyView = null;
let kittyImages = null; // the allocator kittyView was made with
let placed = false; // kittyView has placements on screen

// The session's cat runtime, from the view that started it (null: no cat). A new runtime gets
// the ledges afresh.
export function setScreenRuntime(rt) {
  if (rt === runtime) return;
  unsubscribe?.();
  unsubscribe = null;
  runtime = rt;
  rowHashes = null;
}

function adapt(screen, pool, cellAt, setCell) {
  const w = screen.width;
  return {
    width: w,
    height: screen.height,
    at: (x, y) => cellAt(screen, y * w + x),
    blank: (x, y) => {
      const c = cellAt(screen, y * w + x);
      return c.width === 0 && (c.char === " " || c.char === "") && !paintsBlank(pool, c.styleId);
    },
    set: (x, y, cell) => setCell(screen, x, y, { char: cell.char, styleId: cell.styleId, width: 0, hyperlink: undefined }),
  };
}

// cheap per-row fingerprints of the frame's cells, to tell when its content changed
function hashRows(screen) {
  const out = new Int32Array(screen.height);
  const cells = screen.cells;
  const w = screen.width;
  for (let y = 0; y < screen.height; y++) {
    let h = 0;
    for (let i = y * w * 2, end = (y + 1) * w * 2; i < end; i += 2) h = (Math.imul(h, 31) + cells[i]) | 0;
    out[y] = h;
  }
  return out;
}
const sameRows = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);

// A frame when the cat moved: every move for the kitty cat, a move to another cell for the text cat.
function watch(rt) {
  let drawn = "";
  unsubscribe = rt.subscribe(() => {
    try {
      if (!kitty) {
        const next = JSON.stringify(cellCat(rt.render(), rt.grid()));
        if (next === drawn) return;
        drawn = next;
      }
      requestFrame?.();
    } catch {
      off = true;
    }
  });
}

// Called by the renderer after each frame is rendered (patch 71): screen is the frame's cell buffer,
// cellAt/setCell the renderer's own accessors. ctx: { alt (fullscreen), cursor ({ x, y }),
// schedule (asks the renderer for a frame), cell (the terminal's cell in pixels, { w, h }) }.
export function catFrame(screen, pool, cellAt, setCell, ctx = {}) {
  if (off && !written.length) return;
  try {
    requestFrame = ctx.schedule ?? requestFrame;
    const s = adapt(screen, pool, cellAt, setCell);
    if (written.length) eraseCat(s, written, { blankStyle: screen.emptyStyleId ?? 0 });
    written = [];
    const rt = runtime;
    if (off || !rt) return;
    if (!unsubscribe) watch(rt);
    const hashes = hashRows(screen);
    if (!sameRows(hashes, rowHashes)) {
      const scrolled = rowHashes ? scrollShift(rowHashes, hashes) : 0;
      rowHashes = hashes;
      const cursor = ctx.cursor;
      const keepOut = promptKeepOut(s, Number.isInteger(cursor?.y) ? cursor.y : -1);
      const cell = ctx.cell ?? rt.grid()?.cell ?? DEFAULT_CELL;
      const ledges = scanLedges(s, { keepOut, minCols: Math.ceil(CAT_PX / cell.w) });
      rt.setLedges({ ledges, keepOut, scrolled, ...(Number.isInteger(cursor?.x) ? { prompt: { col: cursor.x } } : {}) });
    }
    if (kitty || !look) return;
    const cat = cellCat(rt.render(), rt.grid());
    if (cat) written = paintCat(s, catCells(cat, look.sprite), { styleOf: (c) => styleFor(pool, c) });
  } catch {
    off = true; // the cat is gone for this session; the frame is left as the renderer drew it
    written = [];
  }
}

// Called by the renderer after catFrame (patch 71): the kitty cat's escape sequences, written after
// the frame, or "" (the text cat, or no cat). kitty: whether the terminal shows kitty graphics;
// images: upstream's image id allocator; pos(col, row): the sequence moving the cursor to a cell.
// When the cat leaves this window (or the text cat takes over) its placements are cleared once.
// A switch between the two cats asks for a frame at once, so neither lingers a frame. When the
// cat is turned off (a throw) with placements on screen, they are cleared once.
export function catOutput({ pos, images, kitty: graphics } = {}) {
  if (off) return giveUp();
  try {
    const was = kitty;
    kitty = Boolean(graphics && look?.palette && runtime);
    if (kitty !== was) requestFrame?.();
    let out = "";
    if (kitty && kittyImages !== images) {
      // the old allocator's placements go with its view
      if (placed) out += kittyView.clear();
      kittyView = createKittyView({ images });
      kittyImages = images;
      kittyView.setPalette(look.palette);
      placed = false;
    }
    const cat = kitty ? runtime.render() : null;
    if (cat) {
      placed = true;
      return out + kittyView.draw({ cat, grid: runtime.grid(), pos });
    }
    if (!placed) return out;
    placed = false;
    return out + kittyView.clear();
  } catch {
    off = true;
    kitty = false;
    return giveUp();
  }
}

// once the cat is off: its placements and images deleted, once
function giveUp() {
  if (!placed) return "";
  placed = false;
  try {
    return kittyView.clear();
  } catch {
    return "";
  }
}

// Whether the last frame has the text cat in it: the renderer must not scroll-copy those cells
// (patch 71 ORs this into the frame's overlayActive, as upstream does for its selection highlight).
export function catOverlay() {
  return written.length > 0;
}

// The kitty cat under cell (col, row): its frame has a pixel under the cell's centre.
function onKittyCat(col, row) {
  const cat = runtime.render();
  const grid = runtime.grid();
  if (!cat || !grid) return false;
  const at = place(cat.name, cat.x, cat.y, cat.rise);
  const x = grid.x + (col + 0.5) * grid.cell.w;
  const y = grid.y + (row + 0.5) * grid.cell.h;
  return hitMask(frame(cat.name, cat.edits))(Math.floor((x - at.x) / SCALE), Math.floor((y - at.y) / SCALE));
}

// The kitty yarn under cell (col, row): the cell's centre is in its picture (resting on the line
// its y names), give or take a cell to each side (as the text yarn).
function onKittyYarn(col, row) {
  const yarn = runtime.render()?.props?.find((p) => p.kind === "yarn");
  const grid = runtime.grid();
  if (!yarn || !grid) return false;
  const x = grid.x + (col + 0.5) * grid.cell.w;
  const y = grid.y + (row + 0.5) * grid.cell.h;
  const w = PIX.yarn[0].length * SCALE, h = PIX.yarn.length * SCALE;
  return x >= yarn.x - grid.cell.w && x < yarn.x + w + grid.cell.w && y >= yarn.y - h && y < yarn.y;
}

const onCat = (col, row) => (kitty ? onKittyCat(col, row) : hitTest(written, col, row));

// The pointer, from the renderer's handlers (patch 71). True when the cat took the event.
export function catPointer(kind, col, row) {
  try {
    const rt = runtime;
    if (off || !rt) return false;
    if (kind === "down") {
      grab = null; // a release we never saw ends the last grab
      if (!onCat(col, row)) return false;
      grab = { col, row, moved: false };
      return true;
    }
    if (!grab) return false;
    if (kind === "move") {
      if (Math.abs(col - grab.col) + Math.abs(row - grab.row) > 1) grab.moved = true;
      if (grab.moved) rt.interact("hold", { x: col, y: row });
      return true;
    }
    if (kind === "up") {
      rt.interact(grab.moved ? "drop" : "pet", { x: col, y: row });
      grab = null;
      return true;
    }
  } catch {}
  return false;
}

// A click the renderer is dispatching (patch 71): -> "cat" | "yarn" | "spot" | null.
export function catClick(col, row, isBlank) {
  try {
    const rt = runtime;
    if (off || !rt) return null;
    const kind = kitty ? (onKittyCat(col, row) ? "cat" : onKittyYarn(col, row) ? "yarn" : isBlank ? "spot" : null) : catClickKind(written, col, row, isBlank);
    if (kind === "yarn") rt.interact("bat");
    else if (kind === "spot") rt.interact("spot", { x: col, y: row });
    else if (kind === "cat") rt.interact("pet");
    return kind;
  } catch {
    return null;
  }
}
