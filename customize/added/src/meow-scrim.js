// A scrim for dialogs that want the whole screen's attention (/update's release review): while one
// is open, everything outside it is drawn faded, so the dialog is where the eye lands.
//
// The transcript in the default (inline) renderer is a live tree drawn every frame, so fading it
// is a pass over the finished frame, like the renderer's own selection highlight: the renderer
// calls scrimFrameStart() before rendering and scrimFrame() on the rendered screen (patch
// 45-dialog-scrim wires both into its frame loop). Only rows in the terminal's viewport are
// touched: rows already in scrollback can't be redrawn, and changing them would make the renderer
// repaint the whole screen.
//
// A dialog asks for the scrim by passing useScrim()'s ref to its outer Box.
import { useCallback, useEffect } from "./vendor/react/react.js";

// truecolor fades toward the theme's subtle colour by this much; palette colours use SGR 2 (faint)
const FADE = 0.62;
const FAINT = { type: "ansi", code: "\x1b[2m", endCode: "\x1b[22m" };
const BG_OFF = "\x1b[49m", INVERSE_OFF = "\x1b[27m", INTENSITY_OFF = "\x1b[22m", FG_OFF = "\x1b[39m";

let target = null; // the dialog's Ink element
let colors = null; // { text, subtle } as {r,g,b}, or null for faint-only
let lastFrameScrimmed = false;

const rgb = (s) => { const m = /rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(s ?? ""); return m ? { r: +m[1], g: +m[2], b: +m[3] } : null; };
const mix = (a, b, t) => `\x1b[38;2;${Math.round(a.r + (b.r - a.r) * t)};${Math.round(a.g + (b.g - a.g) * t)};${Math.round(a.b + (b.b - a.b) * t)}m`;

// theme: the resolved theme object (text and subtle are "rgb(...)" strings on truecolor themes)
export function useScrim(theme, truecolor) {
  const ref = useCallback((node) => {
    target = node;
    if (node) {
      const text = truecolor ? rgb(theme?.text) : null, subtle = truecolor ? rgb(theme?.subtle) : null;
      colors = text && subtle ? { text, subtle } : null;
    }
  }, [theme, truecolor]);
  useEffect(() => () => { target = null; }, []);
  return ref;
}

const active = () => Boolean(target?.yogaNode && target.parentNode);

// before rendering: a frame drawn with the scrim must not be reused as the base of the next one
export function scrimFrameStart() {
  return active() || lastFrameScrimmed;
}

// the faded twin of a style: no background, inverse or bold; the foreground faded
let cache = new Map(), cachePool = null, cacheGen = -1, cacheColors = null;
function faded(pool, id) {
  if (pool !== cachePool || pool.generation !== cacheGen || colors !== cacheColors) {
    cache = new Map(); cachePool = pool; cacheGen = pool.generation; cacheColors = colors;
  }
  let out = cache.get(id);
  if (out !== undefined) return out;
  const tokens = [];
  let fg = false, faint = false;
  for (const t of pool.get(id)) {
    if (t.endCode === BG_OFF || t.endCode === INVERSE_OFF || t.endCode === INTENSITY_OFF) continue;
    if (t.endCode === FG_OFF) {
      fg = true;
      const m = /^\x1b\[38;2;(\d+);(\d+);(\d+)m$/.exec(t.code);
      if (m && colors) { tokens.push({ ...t, code: mix({ r: +m[1], g: +m[2], b: +m[3] }, colors.subtle, FADE) }); continue; }
      faint = true; // a palette colour: only the terminal knows what it looks like
    }
    tokens.push(t);
  }
  if (!fg && colors) tokens.push({ type: "ansi", code: mix(colors.text, colors.subtle, FADE), endCode: FG_OFF });
  else if (!fg || faint) tokens.push(FAINT);
  out = pool.intern(tokens);
  cache.set(id, out);
  return out;
}

// whether a blank cell shows its style: a background, inverse or a line through or under it
const UNDERLINE_OFF = "\x1b[24m", STRIKE_OFF = "\x1b[29m", OVERLINE_OFF = "\x1b[55m";
let blank = new Map(), blankPool = null, blankGen = -1;
function paintsBlank(pool, id) {
  if (pool !== blankPool || pool.generation !== blankGen) { blank = new Map(); blankPool = pool; blankGen = pool.generation; }
  let v = blank.get(id);
  if (v === undefined) {
    v = pool.get(id).some((t) => [BG_OFF, INVERSE_OFF, UNDERLINE_OFF, STRIKE_OFF, OVERLINE_OFF].includes(t.endCode));
    blank.set(id, v);
  }
  return v;
}

// after rendering: fade every visible row outside the dialog. cellAt/setStyle are the renderer's
// own cell accessors; rows is the terminal's height.
export function scrimFrame(screen, pool, cellAt, setStyle, rows = process.stdout.rows ?? 24) {
  const on = active();
  if (!on && !lastFrameScrimmed) return;
  lastFrameScrimmed = on;
  // every cell may differ from what the terminal shows: compare them all
  screen.damage = { x: 0, y: 0, width: screen.width, height: screen.height };
  if (!on) return;
  let top = target.yogaNode.getComputedTop();
  for (let p = target.parentNode; p; p = p.parentNode) if (p.yogaNode) top += p.yogaNode.getComputedTop();
  const bottom = top + target.yogaNode.getComputedHeight();
  // the viewport, as the renderer lays it out: the last rows of a taller screen
  const first = screen.height > rows ? screen.height - rows + 1 : 0;
  for (let y = first; y < screen.height; y++) {
    if (y >= top && y < bottom) continue;
    const row = y * screen.width;
    for (let x = 0; x < screen.width; x++) {
      const cell = cellAt(screen, row + x);
      if (cell.char === " " && !paintsBlank(pool, cell.styleId)) continue; // looks the same faded
      const f = faded(pool, cell.styleId);
      if (f !== cell.styleId) setStyle(screen, x, y, f);
    }
  }
}

// for tests
export function _scrimState() { return { target, colors, lastFrameScrimmed }; }
export function _setScrimTarget(node, c = null) { target = node; colors = c; }
