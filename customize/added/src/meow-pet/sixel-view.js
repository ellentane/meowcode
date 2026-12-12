// Draws the cat as sixel images, for terminals that show sixel graphics but not kitty's (foot,
// xterm, Windows Terminal, iTerm2, mlterm, VS Code's terminal, tmux 3.4 and later).
//
// A sixel image lives in the cells it is drawn over: it scrolls with them, text written there
// overwrites it, and nothing deletes it but an erase. So each picture (the cat, its effects, the
// yarn, the dust, the paw prints) is cut to its opaque pixels and drawn only where every cell it
// covers is blank, and the view remembers those cells. Before the next frame is written the
// renderer puts the view's erase ahead of it: ECH over each row of those cells, from the cursor
// where the last frame left it, which is where the positions were worked out from. The frame then
// writes (and scrolls, if it does) without a cat in it, and the pictures are drawn again after it.
// A frame that changes nothing the cat is on and doesn't move it draws nothing and erases nothing.
//
// The pictures are the kitty cat's (neko.js), painted at the same whole-number scale. A sixel image
// starts at the top left of the cursor's cell, so the offset inside the cell is drawn as clear
// pixels before the picture. The background is left clear (P2=1), the shadow's half-clear pixels
// are dropped and the colours are cut to 16, the fewest registers a sixel terminal has (xterm as a
// VT340). Nothing is drawn on the window's last row: a sixel there would scroll the screen.
import { frame, paint, place, paintPix, GLYPH, PIX, SCALE } from "./neko.js";

const ESC = "\x1b";
const COLORS = 16;
const SOLID = 128; // alpha at or over this is drawn

// ---------------------------------------------------------------- encoding

// the colours of the opaque pixels -> at most `max` of them: the two closest (weighted by how many
// pixels each has) are merged until few enough are left
export function quantize(counts, max = COLORS) {
  let list = [...counts].map(([key, n]) => ({ rgb: key.split(",").map(Number), n }));
  while (list.length > max) {
    let best = Infinity, bi = 0, bj = 1;
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const [a, b] = [list[i].rgb, list[j].rgb];
        const d = ((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2) * Math.min(list[i].n, list[j].n);
        if (d < best) { best = d; bi = i; bj = j; }
      }
    const [p, q] = [list[bi], list[bj]], n = p.n + q.n;
    const merged = { rgb: p.rgb.map((v, k) => (v * p.n + q.rgb[k] * q.n) / n), n };
    list = list.filter((_, k) => k !== bi && k !== bj).concat(merged);
  }
  return list.map((c) => c.rgb.map(Math.round));
}

// The part { x, y, w, h } of img ({ w, h, rgba }), after padX clear columns and padY clear rows,
// as one sixel image with a clear background.
export function sixelSeq(img, { x = 0, y = 0, w = img.w, h = img.h } = {}, padX = 0, padY = 0, max = COLORS) {
  const W = padX + w, H = padY + h;
  const at = (px, py) => ((y + py) * img.w + x + px) * 4;
  const counts = new Map();
  for (let py = 0; py < h; py++)
    for (let px = 0; px < w; px++) {
      const i = at(px, py);
      if (img.rgba[i + 3] < SOLID) continue;
      const key = `${img.rgba[i]},${img.rgba[i + 1]},${img.rgba[i + 2]}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  const pal = quantize(counts, max);
  const nearest = new Map();
  const index = (key) => {
    let c = nearest.get(key);
    if (c !== undefined) return c;
    const rgb = key.split(",").map(Number);
    let best = Infinity;
    pal.forEach((p, k) => {
      const d = (p[0] - rgb[0]) ** 2 + (p[1] - rgb[1]) ** 2 + (p[2] - rgb[2]) ** 2;
      if (d < best) { best = d; c = k; }
    });
    nearest.set(key, c);
    return c;
  };
  const idx = new Int16Array(W * H).fill(-1);
  for (let py = 0; py < h; py++)
    for (let px = 0; px < w; px++) {
      const i = at(px, py);
      if (img.rgba[i + 3] >= SOLID) idx[(padY + py) * W + padX + px] = index(`${img.rgba[i]},${img.rgba[i + 1]},${img.rgba[i + 2]}`);
    }
  const pct = (v) => Math.round((v / 255) * 100);
  let out = `${ESC}P0;1;0q"1;1;${W};${H}` + pal.map((p, k) => `#${k};2;${pct(p[0])};${pct(p[1])};${pct(p[2])}`).join("");
  const run = (ch, n) => (n > 3 ? `!${n}${ch}` : ch.repeat(n));
  for (let y0 = 0; y0 < H; y0 += 6) {
    const used = new Set();
    for (let k = 0; k < 6 && y0 + k < H; k++) for (let px = 0; px < W; px++) { const c = idx[(y0 + k) * W + px]; if (c >= 0) used.add(c); }
    let band = "";
    for (const c of used) {
      let line = "", last = "", n = 0;
      for (let px = 0; px < W; px++) {
        let bits = 0;
        for (let k = 0; k < 6 && y0 + k < H; k++) if (idx[(y0 + k) * W + px] === c) bits |= 1 << k;
        const ch = String.fromCharCode(63 + bits);
        if (ch === last) n++;
        else { line += run(last, n); last = ch; n = 1; }
      }
      if (last !== "?") line += run(last, n); // a clear run at the end needn't be sent
      band += (band ? "$" : "") + `#${c}${line}`;
    }
    out += band + (y0 + 6 < H ? "-" : "");
  }
  return `${out}${ESC}\\`;
}

// the box of img's opaque pixels, { x, y, w, h }, or null when it has none
export function opaqueBox(img) {
  let x0 = img.w, y0 = img.h, x1 = -1, y1 = -1;
  for (let y = 0; y < img.h; y++)
    for (let x = 0; x < img.w; x++)
      if (img.rgba[(y * img.w + x) * 4 + 3] >= SOLID) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// ---------------------------------------------------------------- placing

// The opaque part of a picture whose top-left is (px, py) in desktop pixels, in this window's grid:
// { col, row, X, Y, src, cols, rows } (src the part of the picture drawn, X and Y its offset in the
// first cell, cols and rows the cells it covers counting sixel's six-pixel bands), cut to the rows
// `usable(row)` allows from its first one down. null when none of it is left.
export function fitSixel(px, py, img, box, grid, usable) {
  if (!box) return null;
  const cw = grid.cell.w, ch = grid.cell.h;
  let x = Math.round(px - grid.x) + box.x, y = Math.round(py - grid.y) + box.y;
  let sx = box.x, sy = box.y, w = box.w, h = box.h;
  if (x < 0) { sx -= x; w += x; x = 0; }
  if (y < 0) { sy -= y; h += y; y = 0; }
  w = Math.min(w, grid.cols * cw - x);
  if (w <= 0 || h <= 0) return null;
  let row = Math.floor(y / ch);
  // the first row it may be drawn on, cutting off what is above it
  while (row * ch < y + h && !usable(row)) {
    row++;
    const cut = row * ch - y;
    if (cut >= h) return null;
    sy += cut; h -= cut; y = row * ch;
  }
  const col = Math.floor(x / cw), X = x - col * cw, Y = y - row * ch;
  // the rows its sixel bands take; cut at the first of them it may not use
  const need = (hh) => Math.ceil((Math.ceil((Y + hh) / 6) * 6) / ch);
  for (let k = 0, n = need(h); k < n; k++) {
    if (usable(row + k)) continue;
    const room = Math.floor((k * ch) / 6) * 6 - Y;
    if (room <= 0) return null;
    h = Math.min(h, room);
    break;
  }
  return { col, row, X, Y, src: { x: sx, y: sy, w, h }, cols: Math.ceil((X + w) / cw), rows: need(h) };
}

const editsKey = (edits) => JSON.stringify(Object.entries(edits ?? {}).filter(([, v]) => v).sort(([a], [b]) => (a < b ? -1 : 1)));

export function createSixelView({ cap = 64 } = {}) {
  let pal = null;
  let palKey = "";
  // key -> { img, box }: the painted picture and its opaque box (LRU order)
  const cache = new Map();
  // what the last draw put on screen, as a string to compare, and the erase for it
  let shown = "";
  let erase = "";

  function sprite(key, make) {
    let entry = cache.get(key);
    if (entry) cache.delete(key);
    else {
      const img = make();
      entry = { img, box: opaqueBox(img), seqs: new Map() };
    }
    cache.set(key, entry);
    while (cache.size > cap) cache.delete(cache.keys().next().value);
    return entry;
  }

  function setPalette(next) {
    const key = JSON.stringify(next ?? null);
    if (key === palKey) return;
    cache.clear();
    pal = next ?? null;
    palKey = key;
  }

  // -> { pre, post }: pre goes ahead of this frame (the last pictures' erase, when they are drawn
  // again or go), post after it (the pictures). grid: the runtime's (the whole terminal, desktop
  // pixels); pos(col, row): the cursor move to a terminal cell, from where the frame leaves the
  // cursor, or undefined where nothing may go; blank(col, row): whether the frame's cell at that
  // terminal cell is blank; lastRow: the window's last row. force: the frame changed under the
  // pictures, so they are drawn again even where they haven't moved.
  function draw({ cat, grid, pos, blank, prints = [], force = false }) {
    const wanted = [];
    if (pal && grid && cat) {
      const air = cat.rise > 0;
      wanted.push({ key: `${cat.name}|${editsKey(cat.edits)}|${air}`, make: () => paint(frame(cat.name, cat.edits), pal, { air, jingle: false }), ...place(cat.name, cat.x, cat.y, cat.rise) });
      for (const e of (cat.effects ?? []).slice(0, 8)) {
        const name = GLYPH[e.glyph];
        if (name) wanted.push({ key: `pix:${name}`, make: () => paintPix(name, name === "heart" ? pal.body : pal.subtle), x: e.x, y: e.y });
      }
      const prop = cat.props?.[0];
      if (prop?.kind === "yarn") wanted.push({ key: "pix:yarn", make: () => paintPix("yarn", pal.partner, pal.body), x: prop.x, y: prop.y - PIX.yarn.length * SCALE });
      for (const d of (cat.dust ?? []).slice(0, 9)) wanted.push({ key: "pix:dust", make: () => paintPix("dust", pal.subtle), x: d.x, y: d.y });
    }
    if (pal && grid) for (const p of prints.slice(0, 10)) wanted.push({ key: "pix:paw", make: () => paintPix("paw", pal.subtle), x: p.x, y: p.y });

    // a row the pictures may use: one the renderer can reach, not the window's last
    const usable = (row) => row >= 0 && row < grid.rows - 1 && pos(0, row) !== undefined;
    const spots = [];
    for (const item of wanted) {
      const entry = sprite(item.key, item.make);
      const spot = fitSixel(item.x, item.y, entry.img, entry.box, grid, usable);
      if (!spot) continue;
      let clear = true;
      for (let r = spot.row; clear && r < spot.row + spot.rows; r++) for (let c = spot.col; c < spot.col + spot.cols; c++) if (c >= grid.cols || !blank(c, r)) { clear = false; break; }
      if (clear) spots.push({ entry, key: item.key, spot });
    }
    const now = JSON.stringify(spots.map(({ key, spot }) => [key, spot.col, spot.row, spot.X, spot.Y, spot.src]));
    if (now === shown && !force) return { pre: "", post: "" };
    const pre = erase;
    shown = now;
    let post = "";
    let next = "";
    for (const { entry, spot } of spots) {
      const seqKey = `${spot.X},${spot.Y},${spot.src.x},${spot.src.y},${spot.src.w},${spot.src.h}`;
      let seq = entry.seqs.get(seqKey);
      if (!seq) {
        seq = sixelSeq(entry.img, spot.src, spot.X, spot.Y);
        if (entry.seqs.size > 32) entry.seqs.clear();
        entry.seqs.set(seqKey, seq);
      }
      post += `${pos(spot.col, spot.row)}${seq}`;
      for (let r = spot.row; r < spot.row + spot.rows; r++) next += `${pos(spot.col, r)}${ESC}[${spot.cols}X`;
    }
    erase = next ? `${ESC}7${ESC}[0m${next}${ESC}8` : "";
    return { pre, post: post ? `${ESC}7${post}${ESC}8` : "" };
  }

  // the erase of what is on screen, once (the session stops or the cat goes)
  function clear() {
    const out = erase;
    erase = "";
    shown = "";
    return out;
  }

  return { setPalette, draw, clear, get placed() { return erase !== ""; } };
}
