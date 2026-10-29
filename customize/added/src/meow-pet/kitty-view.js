// Draws the cat as kitty graphics images above the terminal's text, at pixel precision.
//
// A cat message from the keeper (the cat, its effects, the yarn and the dust, all in desktop
// pixels), or the paw prints it left behind, and this window's text grid become escape sequences.
// Each picture is painted in the theme's colours, uploaded once (zlib-deflated RGBA, in chunks)
// under an id from upstream's KittyGraphicsIdAllocator, and kept for later frames; the allocator
// sends it again after a clear or a resize. At most `cap` pictures are kept, the least recently
// used freed first. Every frame each thing is placed: the cell it starts in and its pixel offset
// inside that cell (X, Y), with the part outside this window's grid cut off by the placement's
// source rectangle. The cursor is saved and restored around each placement. A thing that changes
// picture is placed before its old placement is deleted, so there is no frame without it. Whole
// pixels only: nothing is scaled.
//
// The view has no terminal of its own: the renderer hands it the allocator and a `pos(col, row)`
// that returns the escape sequence moving the cursor to a cell (or undefined to skip the item).
import { deflateSync } from "node:zlib";
import { frame, paint, place, paintPix, GLYPH, PIX, SCALE } from "./neko.js";

const ESC = "\x1b";
const CHUNK = 4096; // base64 characters in one chunk of an upload
const Z = 10; // above the text

// placement ids: the cat, then room for eight effects, the yarn, nine specks of dust and ten paw
// prints
const CAT = 1;
const EFFECT = 2;
const EFFECTS = 8;
const PROP = 10;
const DUST = 11;
const SPECKS = 9;
const PRINT = 20;
const PRINTS = 10;

// img: { w, h, rgba } -> the escape sequence(s) that transmit it as image `id`
export function uploadSeq(id, img) {
  const data = deflateSync(img.rgba).toString("base64");
  let out = "";
  for (let i = 0; i < data.length; i += CHUNK) {
    const more = i + CHUNK < data.length ? 1 : 0;
    const keys = i === 0 ? `a=t,f=32,o=z,s=${img.w},v=${img.h},i=${id},q=2,m=${more}` : `m=${more}`;
    out += `${ESC}_G${keys};${data.slice(i, i + CHUNK)}${ESC}\\`;
  }
  return out;
}

// src: the part of the image to show, { x, y, w, h }, when it is cropped
export function placeSeq({ id, pid, X, Y, src, z = Z }) {
  const crop = src ? `,x=${src.x},y=${src.y},w=${src.w},h=${src.h}` : "";
  return `${ESC}_Ga=p,i=${id},p=${pid},X=${X},Y=${Y},z=${z},C=1,q=2${crop}${ESC}\\`;
}

// lowercase d: the placement goes, the image data stays
export function deleteSeq({ id, pid }) {
  return `${ESC}_Ga=d,d=i,i=${id},p=${pid},q=2${ESC}\\`;
}

// An image's top-left (px, py) in desktop pixels -> where it goes in this window's grid, or null
// when none of it is inside: { col, row, X, Y, src } with src set when part of it is cut off.
function fit(px, py, img, grid) {
  let x = Math.round(px - grid.x), y = Math.round(py - grid.y);
  let sx = 0, sy = 0, w = img.w, h = img.h;
  if (x < 0) { sx = -x; w += x; x = 0; }
  if (y < 0) { sy = -y; h += y; y = 0; }
  w = Math.min(w, grid.cols * grid.cell.w - x);
  h = Math.min(h, grid.rows * grid.cell.h - y);
  if (w <= 0 || h <= 0) return null;
  const col = Math.floor(x / grid.cell.w), row = Math.floor(y / grid.cell.h);
  const cropped = sx > 0 || sy > 0 || w < img.w - sx || h < img.h - sy;
  return { col, row, X: x - col * grid.cell.w, Y: y - row * grid.cell.h, src: cropped ? { x: sx, y: sy, w, h } : undefined };
}

// edits that are off don't change the picture, so they don't change its key
const editsKey = (edits) => JSON.stringify(Object.entries(edits ?? {}).filter(([, v]) => v).sort(([a], [b]) => (a < b ? -1 : 1)));

// images: the allocator, { allocate(n, onRefused), transmit(id, fn), free(id) }
export function createKittyView({ images, cap = 64 }) {
  let pal = null;
  let palKey = "";
  // key -> { img, id }: the painted picture, and its image id once it is uploaded (LRU order)
  const cache = new Map();
  // pid -> the image id placed there
  let slots = new Map();

  // forgets the upload of an entry (its placements go with the data)
  function release(entry) {
    if (entry.id === undefined) return;
    for (const [pid, id] of slots) if (id === entry.id) slots.delete(pid);
    images.free(entry.id);
    entry.id = undefined;
  }

  function sprite(key, make) {
    let entry = cache.get(key);
    if (entry) cache.delete(key);
    else entry = { img: make(), id: undefined };
    cache.set(key, entry);
    while (cache.size > cap) {
      const [oldest] = cache.keys();
      release(cache.get(oldest));
      cache.delete(oldest);
    }
    return entry;
  }

  // uploads an entry's picture if it isn't, false when the allocator won't take it
  function upload(entry) {
    if (entry.id !== undefined) return true;
    const id = images.allocate(0, () => { if (entry.id === id) release(entry); });
    if (id === undefined) return false;
    if (!images.transmit(id, (i) => uploadSeq(i, entry.img))) {
      images.free(id);
      return false;
    }
    entry.id = id;
    return true;
  }

  function setPalette(next) {
    const key = JSON.stringify(next ?? null);
    if (key === palKey) return;
    for (const entry of cache.values()) release(entry);
    cache.clear();
    pal = next ?? null;
    palKey = key;
  }

  // prints: paw prints, [{ x, y }] the top-left of each in desktop pixels. Whatever was placed
  // before and isn't drawn now (the cat, when only prints are) is deleted.
  function draw({ cat, grid, pos, prints = [] }) {
    if (!pal || !grid || (!cat && !prints.length)) return "";
    // what to draw: { pid, key, make, x, y } with (x, y) the picture's top-left
    const wanted = [];
    if (cat) {
      const air = cat.rise > 0;
      const at = place(cat.name, cat.x, cat.y, cat.rise);
      wanted.push({ pid: CAT, key: `${cat.name}|${editsKey(cat.edits)}|${air}|false`, make: () => paint(frame(cat.name, cat.edits), pal, { air, jingle: false }), ...at });
      (cat.effects ?? []).slice(0, EFFECTS).forEach((e, i) => {
        const name = GLYPH[e.glyph];
        if (name) wanted.push({ pid: EFFECT + i, key: `pix:${name}`, make: () => paintPix(name, name === "heart" ? pal.body : pal.subtle), x: e.x, y: e.y });
      });
      const prop = cat.props?.[0];
      // the yarn's y is the line it rests on, like the cat's feet
      if (prop?.kind === "yarn") wanted.push({ pid: PROP, key: "pix:yarn", make: () => paintPix("yarn", pal.partner, pal.body), x: prop.x, y: prop.y - PIX.yarn.length * SCALE });
      (cat.dust ?? []).slice(0, SPECKS).forEach((d, i) => wanted.push({ pid: DUST + i, key: "pix:dust", make: () => paintPix("dust", pal.subtle), x: d.x, y: d.y }));
    }
    prints.slice(0, PRINTS).forEach((p, i) => wanted.push({ pid: PRINT + i, key: "pix:paw", make: () => paintPix("paw", pal.subtle), x: p.x, y: p.y }));

    const next = new Map();
    let out = "";
    for (const item of wanted) {
      const entry = sprite(item.key, item.make);
      const spot = fit(item.x, item.y, entry.img, grid);
      const move = spot ? pos(spot.col, spot.row) : undefined;
      if (move === undefined || !upload(entry)) continue;
      out += `${ESC}7${move}${placeSeq({ id: entry.id, pid: item.pid, X: spot.X, Y: spot.Y, src: spot.src })}${ESC}8`;
      next.set(item.pid, entry.id);
    }
    for (const [pid, id] of slots) if (next.get(pid) !== id) out += deleteSeq({ id, pid });
    slots = next;
    return out;
  }

  function clear() {
    let out = "";
    for (const [pid, id] of slots) out += deleteSeq({ id, pid });
    slots = new Map();
    for (const entry of cache.values()) release(entry);
    cache.clear();
    return out;
  }

  return { setPalette, draw, clear };
}
