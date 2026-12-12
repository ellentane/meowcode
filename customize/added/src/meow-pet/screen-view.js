// The cat in the renderer, in both renderers. Patch 71 calls in from the renderer's frame loop, so
// the transcript never re-renders for the cat and a cat frame costs no React work.
//
// Each frame, catFrame finds the window's ledges in it (world.js's scanLedges: the top of each
// block of text at least the cat's width, and the top rule of the prompt box or of the dialog in
// its place; the rest of that box kept out) and tells the runtime, with how far the frame scrolled. The scan reruns only when
// a row's content changes or the frame moves on the terminal. Then the cat is drawn one of two ways: with kitty graphics (catOutput returns the
// escape sequences, written after the frame) or as the text cat in the frame's cells
// (cell-view.js). catOutput says which each frame; catFrame runs before it, so it goes by the last
// frame's answer, the text cat until the first. After the cat left this window, its paw prints are
// drawn the same way along the frame's last row for a minute.
//
// The runtime's grid is the whole terminal. In fullscreen the frame is the terminal, row for row;
// in the default renderer it is the live area, whose first row is `top` on the terminal (negative
// once it is taller than the terminal). Everything told to the runtime or read from its grid is in
// terminal rows; the frame's cells and the renderer's positions are in frame rows. The default
// renderer's frame is often shorter than the terminal, and the renderer can't place anything below
// it. The cat's floor is the top rule of the box at the foot of the frame (promptBox): the prompt
// and the status lines under it are no place for it, nor is a dialog's body. With no such rule on
// the frame (a screen drawn another way) the floor stays as far above the frame's end as the rule
// last was; before any rule was seen it is the first row under the frame, in the default renderer.
// The runtime is told it as `floor`.
//
// The mouse: a press on the cat picks it up (a press and release without moving pets it; a drag
// carries it and lets it drop); a click on the yarn knocks it along; a click on blank space is a
// spot it pounces on. Clicks on text are left to the renderer (selection). The kitty cat is hit
// where its frame has a pixel under the cell's centre, the text cat anywhere in its cells' box.
// Only the window whose room holds the cat answers for it: a neighbour drawing its part of a
// crossing cat leaves the pointer alone.

// The renderer imports this file, so it imports nothing heavy: the view hands it the runtime
// (setScreenRuntime) and the sprites and colours (setCatLook).
import { scanLedges, scrollShift } from "./world.js";
import { createKittyView } from "./kitty-view.js";
import { createSixelView } from "./sixel-view.js";
import { frame, hitMask, place, PIX, SCALE } from "./neko.js";
import { cellCat, catCells, paintCat, eraseCat, hitTest, catClickKind } from "./cell-view.js";

const CAT_PX = 64; // the cat's width in desktop pixels: a ledge is at least this wide
const DEFAULT_CELL = { w: 10, h: 20 }; // until the terminal's cell is known
const TRACE_MS = 60_000; // how long the paw prints stay (the runtime's trace lasts as long)
const PRINTS = 6;
const PRINT_GAP = 4; // columns from one print to the next
const PAW_H = PIX.paw.length * SCALE;

// The terminal row of a default-renderer frame's first row, worked out as upstream does to place
// its images there: the rows above the terminal's top are those past its height (counting a cursor
// on the row under the frame) or those already scrolled out, whichever is more. scrolledOut: the
// renderer's count for the frame before this one, the latest it knows when catFrame runs.
export function frameTop(frame, scrolledOut = 0) {
  const height = frame?.screen?.height, rows = frame?.viewport?.height;
  if (!(height >= 0 && rows > 0)) return 0;
  const tall = Math.max(height, (frame.cursor?.y ?? -1) + 1);
  return 0 - Math.max(0, tall - rows, scrolledOut || 0);
}

// The columns of the paw prints a trace ({ side, at }) leaves on a row `columns` wide at time now:
// six of them, the nearest the side it left by first, each gone in turn from the farthest over the
// trace's minute. None when it left through the door, the floor or the top.
export function tracePrints(trace, columns, now) {
  if (trace?.side !== "left" && trace?.side !== "right") return [];
  const left = Math.max(0, Math.ceil(PRINTS * (1 - Math.max(0, now - trace.at) / TRACE_MS)));
  const out = [];
  for (let i = 0; i < left; i++) {
    const x = trace.side === "right" ? columns - 2 - i * PRINT_GAP : 1 + i * PRINT_GAP;
    if (x >= 0 && x < columns) out.push(x);
  }
  return out;
}

const BOX_GAP = 32; // the most rows from one rule of the box at the foot of the frame up to the next (a long prompt)

// Row y as a rule across the frame, { c0, c1 }, or null: ─ from the first column (or the second) to
// the last (or the one before it) with nothing else at its ends, over at least half the width (a
// title may sit in it). That is how the renderer draws the top and bottom of the prompt box and the
// top of a dialog; a rule in the transcript (markdown's, a table's, a command's output) starts
// further in or behind a bullet, and a box drawn all round starts with its corner.
function ruleAt(screen, y) {
  let n = 0, c0 = -1, c1 = -1, first = -1, last = -1;
  for (let x = 0; x < screen.width; x++) {
    const ch = screen.at(x, y).char;
    if (ch === "" || ch === " ") continue;
    if (first < 0) first = x;
    last = x;
    if (ch !== "─") continue;
    n++;
    if (c0 < 0) c0 = x;
    c1 = x;
  }
  return n >= screen.width / 2 && c0 === first && c0 <= 1 && c1 === last && c1 >= screen.width - 2 ? { c0, c1 } : null;
}

// The box at the foot of the frame: the prompt (a rule over what you type and one under it, the
// status lines below) or the dialog in its place (a rule over it only). Its top rule is always a
// ledge, across the rule's width, and the rows under it to the frame's end are kept out. The top
// rule is the highest of the rules found going up from the frame's end, each no more than BOX_GAP
// rows over the one before, within the last `rows` rows (what the terminal shows; all of them
// when not given). The frame says where nothing else: the renderer's cursor is parked at the
// frame's end, not where you type. -> { ledge: { c0, c1, row } | null, keepOut: [{ y0, y1 }] }
export function promptBox(screen, { rows } = {}) {
  const from = rows > 0 ? Math.max(0, screen.height - rows) : 0;
  let top = null;
  for (let y = screen.height - 1; y >= from; y--) {
    if (top && top.row - y > BOX_GAP) break;
    const rule = ruleAt(screen, y);
    if (rule) top = { ...rule, row: y };
  }
  if (!top) return { ledge: null, keepOut: [] };
  return { ledge: top, keepOut: top.row + 1 < screen.height ? [{ y0: top.row + 1, y1: screen.height - 1 }] : [] };
}
export const promptKeepOut = (screen, opts) => promptBox(screen, opts).keepOut;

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
    sixelView?.setPalette(look?.palette);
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
let kitty = false; // the last catOutput drew the cat as pictures (kitty's or sixel), not as text
let via = null; // which: "kitty" | "sixel" | null
let sixel = null; // whether the terminal shows sixel graphics (its DA1 answer has 4): null until it says
let sixelAsked = false;
let sixelView = null;
let sixelPre = ""; // what catPrelude puts ahead of this frame: the last sixel pictures' erase
let dirty = true; // the frame changed since the sixel pictures were drawn
let frameBlank = null; // (col, frameRow) -> whether the last frame's cell is blank
let kittyView = null;
let kittyImages = null; // the allocator kittyView was made with
let kittyAttach = 0; // the attach kittyView uploaded to (a background session's: a new terminal each time)
let placed = false; // kittyView has placements on screen
let top = 0; // the terminal row of the last frame's first row
let frameRows = null; // the last frame's height
let floorRow = null; // the frame row the cat's floor is on top of: the prompt's, else the frame's end
let promptRows = null; // the rows from the prompt's rule to the frame's end, when a rule was last found
let told = null; // the cell size last told to the runtime, as "<w>x<h>"
let upstreamCell; // the terminal's cell as upstream last handed it to a frame ({ width, height } px)
let asked = null; // the attach and width the cell was last asked for (a background session's)
let holdCell = false; // a new attach's terminal hasn't answered yet: upstream's cell is the last one's
let askSeq = 0;
const CELL_HOLD_MS = 1000; // the longest the cell is held back for a terminal's answer

// The session's cat runtime, from the view that started it (null: no cat). A new runtime gets
// the ledges afresh.
export function setScreenRuntime(rt) {
  if (rt === runtime) return;
  unsubscribe?.();
  unsubscribe = null;
  runtime = rt;
  // the runtime asks for a frame to learn whether this session's screen is still drawn
  try {
    rt?.wantFrames?.(() => requestFrame?.());
  } catch {}
  rowHashes = null;
  // a new session asks its terminal again whether it draws sixel
  sixel = null;
  sixelAsked = false;
  dirty = true;
  top = 0;
  frameRows = null;
  floorRow = null;
  promptRows = null;
  told = null;
  asked = null;
  holdCell = false;
}

// the terminal's cell as upstream knows it ({ width, height } px) -> { w, h }, or null
export const cellOf = (c) => (c?.width > 0 && c?.height > 0 ? { w: c.width, h: c.height } : null);
// the terminal's cell as upstream knows it, as the last frame had it -> { w, h }, or null (no frame yet)
export const terminalCell = () => cellOf(upstreamCell);

// the paw prints after the cat left, if it isn't here: the columns they are in, or []
function printsNow(rt, columns) {
  return rt.render() ? [] : tracePrints(rt.traces(), columns, Date.now());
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

// A frame when the cat moved: every move for the kitty cat, a move to another cell for the text cat
// (or a paw print gone).
function watch(rt) {
  let drawn = "";
  unsubscribe = rt.subscribe(() => {
    try {
      if (!kitty) {
        const next = JSON.stringify([cellCat(rt.render(), rt.grid()), printsNow(rt, rt.grid()?.cols ?? 0).length]);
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
// schedule (asks the renderer for a frame), cell (the terminal's cell in pixels, { width, height },
// once it is known), askCell() (asks the terminal for its cell: a background session never does on
// its own, so it is asked for each terminal attached and again when the width changes, as a font
// change does), top (the terminal row of the frame's first row, frameTop) }.
export function catFrame(screen, pool, cellAt, setCell, ctx = {}) {
  if ("cell" in ctx) upstreamCell = ctx.cell;
  if (off && !written.length) return;
  try {
    requestFrame = ctx.schedule ?? requestFrame;
    const s = adapt(screen, pool, cellAt, setCell);
    if (written.length) eraseCat(s, written, { blankStyle: screen.emptyStyleId ?? 0 });
    written = [];
    const rt = runtime;
    if (off || !rt) return;
    rt.framed?.();
    if (!unsubscribe) watch(rt);
    const attached = rt.attached?.();
    if (attached?.on && ctx.askCell) {
      const key = `${attached.generation}|${screen.width}`;
      const asking = key !== asked ? ctx.askCell() : undefined; // undefined: no querier yet, asked next frame
      if (asking !== undefined) {
        // a new attach: upstream's cell is still the last terminal's until this one answers
        if (asked?.split("|")[0] !== String(attached.generation)) {
          told = null;
          holdCell = true;
        }
        asked = key;
        const seq = ++askSeq;
        const answered = () => {
          if (seq === askSeq) holdCell = false;
          requestFrame?.(); // the answer is in upstream's cell: the next frame tells the runtime
        };
        const late = new Promise((r) => setTimeout(r, CELL_HOLD_MS).unref?.());
        Promise.race([Promise.resolve(asking), late]).then(answered, answered);
      }
    }
    if (!sixelAsked && ctx.askDa1 && !attached?.on) {
      const asking = ctx.askDa1();
      if (asking !== undefined) {
        sixelAsked = true;
        Promise.resolve(asking).then(
          (r) => {
            sixel = Boolean(r?.params?.includes?.(4));
            if (sixel) requestFrame?.();
          },
          () => { sixel = false; },
        );
      }
    }
    frameBlank = (x, y) => x >= 0 && y >= 0 && x < s.width && y < s.height && s.blank(x, y);
    const cell = cellOf(ctx.cell);
    if (cell && !holdCell && `${cell.w}x${cell.h}` !== told) {
      told = `${cell.w}x${cell.h}`;
      rt.setScreen({ cell });
    }
    const wasTop = top;
    top = Number.isInteger(ctx.top) ? ctx.top : 0;
    frameRows = screen.height;
    const hashes = hashRows(screen);
    if (!sameRows(hashes, rowHashes) || top !== wasTop) {
      dirty = true;
      // rows the content moved up the terminal: up the frame, and the frame up the terminal
      const scrolled = rowHashes ? scrollShift(rowHashes, hashes) + wasTop - top : 0;
      rowHashes = hashes;
      const cursor = ctx.cursor;
      const box = promptBox(s, { rows: rt.grid()?.rows });
      const kept = box.keepOut;
      const minCols = Math.ceil(CAT_PX / (cell ?? rt.grid()?.cell ?? DEFAULT_CELL).w);
      // the scan leaves the rule's row to the rule's own ledge; a ledge on the terminal's first row
      // or above it is out of the window
      const scanned = scanLedges(s, { keepOut: box.ledge ? [{ y0: box.ledge.row, y1: box.ledge.row }, ...kept] : kept, minCols });
      const ledges = (box.ledge ? [...scanned, box.ledge].sort((a, b) => a.row - b.row || a.c0 - b.c0) : scanned)
        .map((l) => ({ ...l, row: l.row + top }))
        .filter((l) => l.row >= 1);
      const keepOut = kept.map((k) => ({ y0: k.y0 + top, y1: k.y1 + top }));
      // on the box's top rule; with none on this frame, where the rule last was above the frame's
      // end, so a screen without one doesn't let the cat down among the status lines; before any
      // rule, under the frame (the default renderer's; fullscreen's is the grid's)
      if (box.ledge) promptRows = screen.height - box.ledge.row;
      floorRow = box.ledge ? box.ledge.row : promptRows === null ? screen.height : Math.max(1, screen.height - promptRows);
      const floor = floorRow < screen.height || !ctx.alt ? { floor: top + floorRow } : {};
      rt.setLedges({ ledges, keepOut, scrolled, ...(Number.isInteger(cursor?.x) ? { prompt: { col: cursor.x } } : {}), ...floor });
    }
    // pictures, kitty's or sixel (catOutput picks sixel as soon as the terminal says it draws them)
    if (kitty || (sixel && look?.palette && !attached?.on) || !look) return;
    const cat = cellCat(rt.render(), rt.grid());
    const style = { styleOf: (c) => styleFor(pool, c) };
    if (cat) written = paintCat(s, catCells(cat, look.sprite).map((c) => ({ ...c, y: c.y - top })), style);
    else written = paintCat(s, printsNow(rt, screen.width).map((x) => ({ x, y: Math.max(0, (floorRow ?? screen.height) - 1), ch: "·", kind: "trace" })), style);
  } catch {
    off = true; // the cat is gone for this session; the frame is left as the renderer drew it
    written = [];
  }
}

// Called by the renderer after catFrame (patch 71): the kitty cat's escape sequences, written after
// the frame, or "" (the text cat, or no cat). kitty: whether the terminal shows kitty graphics;
// images: upstream's image id allocator; pos(col, row): the sequence moving the cursor to a cell
// of the frame; top: the frame's first row on the terminal for this frame (default: catFrame's, from
// the last one). A background session never asks its terminal (upstream's kitty is false there):
// the runtime says whether the terminal attached to it shows kitty graphics, and each attach is a
// new terminal, without the pictures uploaded to the last. After the cat leaves this window its
// paw prints are placed for a minute; when there is nothing left to show (or the text cat takes
// over) the placements are cleared once.
// A switch between the two cats asks for a frame at once, so neither lingers a frame. When the
// cat is turned off (a throw) with placements on screen, they are cleared once. exiting: this is
// the last frame (upstream draws one while it unmounts): the placements and pictures are deleted,
// as nothing would delete them later.
export function catOutput({ pos, images, kitty: graphics, top: firstRow, exiting } = {}) {
  if (off || exiting) return clearPlaced();
  try {
    const was = via;
    const attached = runtime?.attached?.() ?? null;
    const ready = Boolean(look?.palette && runtime);
    via = !ready ? null : graphics || attached?.kitty ? "kitty" : sixel && !attached?.on ? "sixel" : null;
    kitty = via !== null;
    let out = "";
    if (via !== was) {
      requestFrame?.();
      // the other way's pictures go
      if (was === "kitty" && placed) {
        placed = false;
        out += kittyView.clear();
      }
      if (was === "sixel" && sixelView) sixelPre += sixelView.clear();
    }
    // this frame's first row, now that its scrolled-out rows are known (catFrame only had the last frame's)
    const rowOne = Number.isInteger(firstRow) ? firstRow : top;
    if (via === "sixel") return out + sixelOutput(pos, rowOne);
    const attach = attached?.generation ?? 0;
    if (kitty && (kittyImages !== images || kittyAttach !== attach)) {
      // the old allocator's (or terminal's) placements go with its view
      if (placed) out += kittyView.clear();
      kittyView = createKittyView({ images });
      kittyImages = images;
      kittyAttach = attach;
      kittyView.setPalette(look.palette);
      placed = false;
    }
    const cat = kitty ? runtime.render() : null;
    const grid = kitty ? runtime.grid() : null;
    const prints = grid ? printsAt(grid, rowOne) : [];
    if (cat || prints.length) {
      placed = true;
      return out + kittyView.draw({ cat, grid, pos: (col, row) => pos(col, row - rowOne), prints });
    }
    if (!placed) return out;
    placed = false;
    return out + kittyView.clear();
  } catch {
    off = true;
    kitty = false;
    via = null;
    return clearPlaced();
  }
}

// the paws' 8 px stand on the floor the runtime was told: the prompt's rule, else the line under
// the frame's last row (this frame's, on the terminal)
function printsAt(grid, rowOne) {
  const floor = grid.y + Math.min(grid.rows, rowOne + (floorRow ?? frameRows ?? grid.rows)) * grid.cell.h;
  return printsNow(runtime, grid.cols).map((col) => ({ x: grid.x + col * grid.cell.w, y: floor - PAW_H }));
}

// The sixel cat: drawn after the frame, with its last pictures erased ahead of it (catPrelude),
// when it moved or the frame changed under it.
function sixelOutput(pos, rowOne) {
  if (!sixelView) {
    sixelView = createSixelView();
    sixelView.setPalette(look.palette);
  }
  const grid = runtime.grid();
  const cat = runtime.render();
  const { pre, post } = sixelView.draw({
    cat,
    grid,
    prints: grid ? printsAt(grid, rowOne) : [],
    pos: (col, row) => pos(col, row - rowOne),
    blank: (col, row) => frameBlank?.(col, row - rowOne) ?? false,
    force: dirty,
  });
  dirty = false;
  sixelPre += pre;
  return post;
}

// Called by the renderer right after catOutput (patch 71): what goes ahead of this frame's own
// output, once: the sixel cat's erase of its last pictures. It was worked out from where the last
// frame left the cursor, which is where this frame starts.
export function catPrelude() {
  const out = sixelPre;
  sixelPre = "";
  return out;
}

// the cat's pictures deleted, once: the kitty cat's at once, the sixel cat's ahead of the frame
function clearPlaced() {
  if (sixelView?.placed) sixelPre += sixelView.clear();
  if (!placed) return "";
  placed = false;
  try {
    return kittyView.clear();
  } catch {
    return "";
  }
}

// Called by the renderer right before the session suspends (patch 71, ctrl+z): the escape
// sequences deleting the kitty cat, written ahead of upstream's own, so a stopped session leaves no
// cat on the terminal. The runtime takes the window out of the cat's rooms until the session
// continues, so the cat isn't left where nobody draws it. The next frame after it resumes places
// the cat again.
export function catSuspend() {
  const out = clearPlaced() + catPrelude();
  try {
    runtime?.suspend?.();
  } catch {}
  return out;
}

// Whether the last frame has the text cat in it: the renderer must not scroll-copy those cells
// (patch 71 ORs this into the frame's overlayActive, as upstream does for its selection highlight).
export function catOverlay() {
  return written.length > 0 || Boolean(sixelView?.placed);
}

// whether the cat is in this window's room (a runtime without the question: it is)
const holding = (rt) => rt.holding?.() !== false;

// The kitty cat under cell (col, row): its frame has a pixel under the cell's centre.
function onKittyCat(col, row) {
  if (!holding(runtime)) return false;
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
  if (!holding(runtime)) return false;
  const yarn = runtime.render()?.props?.find((p) => p.kind === "yarn");
  const grid = runtime.grid();
  if (!yarn || !grid) return false;
  const x = grid.x + (col + 0.5) * grid.cell.w;
  const y = grid.y + (row + 0.5) * grid.cell.h;
  const w = PIX.yarn[0].length * SCALE, h = PIX.yarn.length * SCALE;
  return x >= yarn.x - grid.cell.w && x < yarn.x + w + grid.cell.w && y >= yarn.y - h && y < yarn.y;
}

// the text cat's cells are frame rows
const onCat = (col, row) => (kitty ? onKittyCat(col, row) : holding(runtime) && hitTest(written, col, row - top));

// The pointer, from the renderer's handlers (patch 71), at a cell of the frame. True when the cat
// took the event.
export function catPointer(kind, col, frameRow) {
  try {
    const row = frameRow + top;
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

// A click the renderer is dispatching (patch 71), at a cell of the frame: -> "cat" | "yarn" |
// "spot" | null.
export function catClick(col, frameRow, isBlank) {
  try {
    const rt = runtime;
    if (off || !rt) return null;
    const row = frameRow + top;
    const kind = kitty ? (onKittyCat(col, row) ? "cat" : onKittyYarn(col, row) ? "yarn" : isBlank ? "spot" : null) : holding(rt) ? catClickKind(written, col, frameRow, isBlank) : isBlank ? "spot" : null;
    if (kind === "yarn") rt.interact("bat");
    else if (kind === "spot") rt.interact("spot", { x: col, y: row });
    else if (kind === "cat") rt.interact("pet");
    return kind;
  } catch {
    return null;
  }
}
