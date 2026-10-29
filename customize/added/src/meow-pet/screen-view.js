// The cat on the whole screen (fullscreen renderer). It is drawn into each finished frame, the
// way the dialog scrim is (patch 71 calls catFrame from the renderer's frame loop), so the
// transcript never re-renders for it and a cat frame costs no React work.
//
// Ledges come from the frame itself: a run of text with at least three blank rows above it,
// over at least the cat's width, is somewhere to stand (the row the cat stands on is the lowest
// blank one). The scan reruns only when a row's content changes. The cat only ever goes on blank
// cells: if any of its cells would cover something, it isn't drawn that frame. The renderer
// copies unchanged regions from the last frame, cat included, so each frame starts by putting
// back the cells it drew last time (where they are still its own).
//
// The mouse: a press on the cat picks it up (a press and release without moving pets it; a drag
// carries it and lets it drop); a click on the yarn knocks it along; a click on blank space is a
// spot it pounces on. Clicks on text are left to the renderer (selection).
//
// screen: the pure part works on { width, height, at(x, y) -> { char, width }, blank(x, y),
// set(x, y, cell) }; catFrame adapts the renderer's screen to it.

// The renderer imports this file, so it imports nothing heavy: the view hands it the runtime
// (setScreenRuntime) and the sprites and colours (setCatLook).
const MASCOT_WIDTH = 9; // the text cat, in cells
const MASCOT_HEIGHT = 3;

const ROOM = 3; // blank rows a ledge needs above it: the cat's height
const GAP = 3; // blank cells that split one run of text from the next
const PROPS = { yarn: "◉" };

// ---------------------------------------------------------------- ledges

// screen: { width, height, blank(x, y) }; keepOut: [{ y0, y1 }] rows the cat must not stand in.
// -> [{ x0, x1, y }], y being the row the cat's feet are on.
export function ledges(screen, keepOut = []) {
  const out = [];
  for (let t = ROOM; t < screen.height; t++) {
    const y = t - 1;
    if (keepOut.some((k) => k.y0 <= y && k.y1 >= y - (ROOM - 1))) continue;
    // runs of text on row t, split by GAP blank cells
    let x = 0;
    while (x < screen.width) {
      while (x < screen.width && screen.blank(x, t)) x++;
      if (x >= screen.width) break;
      const a = x;
      let b = x;
      let gap = 0;
      for (; x < screen.width && gap < GAP; x++) {
        if (screen.blank(x, t)) gap++;
        else {
          gap = 0;
          b = x;
        }
      }
      // the parts of [a, b] with ROOM blank rows above them, at least the cat's width
      let s = -1;
      for (let c = a; c <= b + 1; c++) {
        let room = c <= b;
        for (let r = t - ROOM; room && r < t; r++) room = screen.blank(c, r);
        if (room && s < 0) s = c;
        if (!room && s >= 0) {
          if (c - s >= MASCOT_WIDTH) out.push({ x0: s, x1: c - 1, y });
          s = -1;
        }
      }
      x = b + 1;
    }
  }
  return out;
}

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

// ---------------------------------------------------------------- drawing

// The cells of a render, placed: [{ x, y, ch, kind: body|face|effect|yarn, sx, sy, glyph }].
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
  for (const e of render.effects ?? [])
    [...String(e.glyph)].forEach((ch, i) => out.push({ x: render.x + e.dx + i, y: top + e.dy, ch, kind: "effect", glyph: e.glyph }));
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
// theme's colours for the eyes, the yarn and the effects, as "rgb(...)" or "ansi:..." strings.
let look = null;
export function setCatLook(next) {
  look = next;
  styles = new Map();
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

let written = []; // what the last frame drew
let rowHashes = null;
let platforms = [];
let requestFrame = null;
let subscribedTo = null;
let off = false;
let grab = null; // a press on the cat: { col, row, moved }
let runtime = null;

// The session's cat runtime, from the view that started it (null: no cat).
export function setScreenRuntime(rt) {
  runtime = rt;
}
const peekCatRuntime = () => runtime;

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

// Called by the renderer after each frame is rendered (patch 71): screen is the frame's cell buffer,
// cellAt/setCell the renderer's own accessors. ctx: { alt (fullscreen), cursor ({ x, y }),
// schedule (asks the renderer for a frame) }.
export function catFrame(screen, pool, cellAt, setCell, ctx = {}) {
  if (off) return;
  try {
    requestFrame = ctx.schedule ?? requestFrame;
    const s = adapt(screen, pool, cellAt, setCell);
    if (written.length) eraseCat(s, written, { blankStyle: screen.emptyStyleId ?? 0 });
    written = [];
    const rt = peekCatRuntime();
    if (!ctx.alt || !look || !rt) return;
    if (subscribedTo !== rt) {
      subscribedTo = rt;
      // a frame only when the cat moved a cell (transitional, with cellRender)
      let drawn = null;
      rt.subscribe(() => {
        const next = rt.cellRender();
        if (next !== drawn) {
          drawn = next;
          requestFrame?.();
        }
      });
    }
    const hashes = hashRows(screen);
    if (!sameRows(hashes, rowHashes)) {
      rowHashes = hashes;
      const cursorRow = Number.isInteger(ctx.cursor?.y) ? ctx.cursor.y : -1;
      platforms = ledges(s, promptKeepOut(s, cursorRow));
      if (platforms.length) {
        const lowest = Math.max(...platforms.map((p) => p.y));
        rt.setWorld({ width: screen.width, height: lowest + 1, platforms, props: [], prompt: { x: Number.isInteger(ctx.cursor?.x) ? ctx.cursor.x : screen.width - 14 }, screen: true });
      }
    }
    const render = rt.cellRender();
    if (!render || !platforms.length) return;
    written = paintCat(s, catCells(render, look.sprite), { styleOf: (c) => styleFor(pool, c) });
  } catch {
    off = true; // the cat is gone for this session; the frame is left as the renderer drew it
    written = [];
  }
}

// Whether the last frame has the cat in it: the renderer must not scroll-copy those cells (patch 71
// ORs this into the frame's overlayActive, as upstream does for its selection highlight).
export function catOverlay() {
  return written.length > 0;
}

// The pointer, from the renderer's handlers (patch 71). True when the cat took the event.
export function catPointer(kind, col, row) {
  try {
    const rt = peekCatRuntime();
    if (off || !rt) return false;
    if (kind === "down") {
      grab = null; // a release we never saw ends the last grab
      if (!hitTest(written, col, row)) return false;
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
    const rt = peekCatRuntime();
    if (off || !rt) return null;
    const kind = catClickKind(written, col, row, isBlank);
    if (kind === "yarn") rt.interact("bat");
    else if (kind === "spot") rt.interact("spot", { x: col, y: row });
    else if (kind === "cat") rt.interact("pet");
    return kind;
  } catch {
    return null;
  }
}
