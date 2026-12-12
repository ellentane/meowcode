// The parts every screen capture shares: a throwaway home for the installed build, a session of
// it under a pty, and the screen it drew turned into an SVG in the theme's colours.
//
// The session is the end-to-end tests' own driver (test/support/pty-tui.js: scripts/pty-harness.py's
// terminal, kept with pyte, steered over stdin), so a capture waits on what the screen shows and
// never on a fixed delay. Nothing here reads or writes the real config directory, keyring or
// desktop: the build gets a config dir, HOME and XDG_RUNTIME_DIR of its own under TMPDIR, a dead
// session bus, no Hyprland, every provider base on a closed port, and a scripted cat
// (MEOWCODE_CAT_SCRIPT), which runs on a private keeper and saves nothing.
//
// Run the capture scripts with TMPDIR pointing at a fresh directory: the homes go under it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inflateSync, deflateSync } from "node:zlib";

export const REPO = path.resolve(import.meta.dirname, "../..");
export const OUT = path.join(REPO, "docs/assets");
export const BIN = process.env.MEOWCODE_BIN ?? path.join(os.homedir(), ".local/share/meowcode/meowcode-current");

// The driver reads MEOWCODE_BIN when it is first imported.
process.env.MEOWCODE_BIN = BIN;
const { startTui, PYTE, sleep } = await import("../../test/support/pty-tui.js");
export { sleep };

// ---- a home for one session -------------------------------------------------------------------

// A home under TMPDIR: HOME, a config dir with onboarding done and the working directory trusted,
// and a working directory at ~/projects/<project>, so the banner shows a short path.
export function makeHome({ project = "cafe", files = {}, config = {}, settings = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-screen-"));
  const home = path.join(root, "home");
  const configDir = path.join(root, "config");
  const cwd = path.join(home, "projects", project);
  const run = path.join(root, "run");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(run, { mode: 0o700 });
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), text);
  }
  fs.writeFileSync(path.join(configDir, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true, hasSeenAutoDefaultNotice: true, theme: "dark",
    projects: { [cwd]: { hasTrustDialogAccepted: true } }, ...config,
  }));
  fs.writeFileSync(path.join(configDir, "settings.json"), JSON.stringify(settings));
  return { root, home, configDir, cwd, run, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

// The cat's script: [{ at: ms after start, event }], as MEOWCODE_CAT_SCRIPT reads it.
function catScript(home, moments) {
  const file = path.join(home.root, "cat.jsonl");
  fs.writeFileSync(file, moments.map((m) => JSON.stringify(m)).join("\n") + "\n");
  return file;
}

// Starts the build in `home` on a cols x rows terminal, its cells the SVG's (CELL_W x CELL_H
// pixels). `cat` is the cat's script (the session's own events never reach a scripted cat). The
// terminal shows kitty graphics, so the cat is the image cat, unless `kitty` is false: then it is
// the text cat of a terminal without images.
export function session(home, { args = [], env = {}, cols = 100, rows = 30, cat = [], kitty = true } = {}) {
  if (!PYTE) throw new Error(`no python with pyte, or no build at ${BIN}`);
  return startTui({
    args, cols, rows, cwd: home.cwd, configDir: home.configDir, cell: { w: CELL_W, h: CELL_H }, kitty,
    env: {
      HOME: home.home, XDG_RUNTIME_DIR: home.run, HYPRLAND_INSTANCE_SIGNATURE: "",
      DISABLE_AUTOUPDATER: "1", MEOWCODE_CAT: "on", MEOWCODE_CAT_SCRIPT: catScript(home, cat), ...env,
    },
  });
}

// ---- the screen as SVG ------------------------------------------------------------------------

// The terminal the screens are drawn in. The theme's own colours are truecolor and come through
// as they are; this palette only answers the 16 named colours and the defaults.
const TERM = {
  bg: "#1c1622", fg: "#e9e1ef", chrome: "#2a2131", dim: "#6f6378",
  named: {
    black: "#2a2131", red: "#f07a9a", green: "#8fd6a8", brown: "#e8c07a", blue: "#8ab4f8", magenta: "#e270d6", cyan: "#7fd4d4", white: "#d9cfe0",
    brightblack: "#6f6378", brightred: "#ff9cb5", brightgreen: "#a8e8bd", brightbrown: "#f5d59a", brightblue: "#a9c8ff", brightmagenta: "#f09ae6", brightcyan: "#a0e6e6", brightwhite: "#ffffff",
  },
};
// A cell is CELL_W x CELL_H pixels both in the SVG and in the terminal the build is told of, so a
// kitty image's pixels are the SVG's.
const CELL_W = 10, CELL_H = 20, FONT = 16.25, PAD = 18, BAR = 34;
const colour = (c, fallback) => (!c || c === "default" ? fallback : /^[0-9a-f]{6}$/i.test(c) ? `#${c.toLowerCase()}` : TERM.named[c] ?? fallback);
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Block elements as quadrants of a cell: [top-left, top-right, bottom-left, bottom-right].
const QUAD = {
  "▘": [1, 0, 0, 0], "▝": [0, 1, 0, 0], "▖": [0, 0, 1, 0], "▗": [0, 0, 0, 1],
  "▀": [1, 1, 0, 0], "▄": [0, 0, 1, 1], "▌": [1, 0, 1, 0], "▐": [0, 1, 0, 1], "█": [1, 1, 1, 1],
  "▚": [1, 0, 0, 1], "▞": [0, 1, 1, 0], "▙": [1, 0, 1, 1], "▛": [1, 1, 1, 0], "▜": [1, 1, 0, 1], "▟": [0, 1, 1, 1],
};
// The eighth blocks: [x, y, width, height] as fractions of a cell.
const EIGHTH = { "▔": [0, 0, 1, 1 / 8], "▁": [0, 7 / 8, 1, 1 / 8], "▏": [0, 0, 1 / 8, 1], "▕": [7 / 8, 0, 1 / 8, 1] };
// A sextant (U+1FB00..1FB3B) as its 2x3 cells, bit 0 top-left .. bit 5 bottom-right; the code
// points skip the patterns that are half blocks already (21 and 42).
function sextant(ch) {
  const n = ch.codePointAt(0) - 0x1fb00;
  if (n < 0 || n > 0x3b) return null;
  let p = n + 1;
  if (p >= 21) p++;
  if (p >= 42) p++;
  return [0, 1, 2, 3, 4, 5].map((b) => (p >> b) & 1);
}
// Box drawing as strokes from the cell's middle: [up, right, down, left], `r` for a rounded corner.
const BOX = {
  "─": [0, 1, 0, 1], "│": [1, 0, 1, 0], "┌": [0, 1, 1, 0], "┐": [0, 0, 1, 1], "└": [1, 1, 0, 0], "┘": [1, 0, 0, 1],
  "├": [1, 1, 1, 0], "┤": [1, 0, 1, 1], "┬": [0, 1, 1, 1], "┴": [1, 1, 0, 1], "┼": [1, 1, 1, 1],
  "⎿": [1, 1, 0, 0], // upstream's tool-result elbow
  "╭": [0, 1, 1, 0, "r"], "╮": [0, 0, 1, 1, "r"], "╰": [1, 1, 0, 0, "r"], "╯": [1, 0, 0, 1, "r"],
};

function shapes(ch, x, y, fill) {
  const w = CELL_W, h = CELL_H, out = [];
  const rect = (rx, ry, rw, rh) => out.push(`<rect x="${(x + rx).toFixed(2)}" y="${(y + ry).toFixed(2)}" width="${rw.toFixed(2)}" height="${rh.toFixed(2)}" fill="${fill}"/>`);
  if (QUAD[ch]) {
    const [a, b, c, d] = QUAD[ch];
    if (a) rect(0, 0, w / 2, h / 2);
    if (b) rect(w / 2, 0, w / 2, h / 2);
    if (c) rect(0, h / 2, w / 2, h / 2);
    if (d) rect(w / 2, h / 2, w / 2, h / 2);
    return out;
  }
  const eighth = EIGHTH[ch];
  if (eighth) {
    const [ex, ey, ew, eh] = eighth;
    rect(ex * w, ey * h, ew * w, eh * h);
    return out;
  }
  const sx = sextant(ch);
  if (sx) {
    sx.forEach((on, i) => { if (on) rect((i % 2) * w / 2, Math.floor(i / 2) * h / 3, w / 2, h / 3); });
    return out;
  }
  if (BOX[ch]) {
    const [u, r, d, l, round] = BOX[ch], mx = x + w / 2, my = y + h / 2;
    const line = (x1, y1, x2, y2) => out.push(`<path d="M${x1.toFixed(2)} ${y1.toFixed(2)}L${x2.toFixed(2)} ${y2.toFixed(2)}" stroke="${fill}" stroke-width="1.3" fill="none"/>`);
    if (round) {
      const rad = Math.min(w, h) / 2;
      const [dx, dy] = [r ? 1 : -1, d ? 1 : -1];
      out.push(`<path d="M${(mx + dx * (w / 2)).toFixed(2)} ${my.toFixed(2)}L${(mx + dx * rad).toFixed(2)} ${my.toFixed(2)}Q${mx.toFixed(2)} ${my.toFixed(2)} ${mx.toFixed(2)} ${(my + dy * rad).toFixed(2)}L${mx.toFixed(2)} ${(my + dy * (h / 2)).toFixed(2)}" stroke="${fill}" stroke-width="1.3" fill="none"/>`);
      return out;
    }
    if (u) line(mx, y, mx, my);
    if (d) line(mx, my, mx, y + h);
    if (l) line(x, my, mx, my);
    if (r) line(mx, my, x + w, my);
    return out;
  }
  return null;
}

// ---- kitty images as PNG ----------------------------------------------------------------------

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const len = Buffer.alloc(4), crc = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
// RGBA pixels -> a PNG file
function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head[8] = 8; // bits per channel
  head[9] = 6; // RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", head), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}
// An image as the harness kept it ({ f, o, s, v, data }: kitty's format, compression, size and
// base64 payload) -> { w, h, png }, decoded once
const decoded = new WeakMap();
function decodeImage(src) {
  if (!decoded.has(src)) decoded.set(src, decodeOnce(src));
  return decoded.get(src);
}
function decodeOnce({ f, o, s, v, data }) {
  let bytes = Buffer.from(data, "base64");
  if (o === "z") bytes = inflateSync(bytes);
  if (f === 100) return { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20), png: bytes };
  if (f === 24) {
    const rgba = Buffer.alloc(s * v * 4, 255);
    for (let i = 0; i < s * v; i++) bytes.copy(rgba, i * 4, i * 3, i * 3 + 3);
    bytes = rgba;
  }
  return { w: s, h: v, png: png(s, v, bytes) };
}

// The kitty placements as SVG, from the screen's `kitty` ({ cell, placements, images }), for the
// rows [from, to) drawn at the top of the screen area. Each image is a <defs> entry, each
// placement a viewport onto it at its cell plus its pixel offset, cut to its source rectangle and
// scaled from the terminal's cell to the SVG's. Returns { defs, below, above } (z < 0 goes under
// the text) and the last row any placement reaches.
function kittySvg(kitty, from, to) {
  if (!kitty?.placements?.length) return { defs: "", below: "", above: "", lastRow: -1 };
  const [cw, ch] = kitty.cell;
  const kx = CELL_W / cw, ky = CELL_H / ch;
  const images = new Map();
  const defs = [], below = [], above = [];
  let lastRow = -1;
  for (const p of kitty.placements) {
    const src = kitty.images[String(p.id)];
    if (!src) continue;
    if (!images.has(p.id)) {
      const img = decodeImage(src);
      images.set(p.id, img);
      defs.push(`<image id="kitty${p.id}" width="${img.w}" height="${img.h}" style="image-rendering:pixelated" href="data:image/png;base64,${img.png.toString("base64")}"/>`);
    }
    const img = images.get(p.id);
    const sx = p.x, sy = p.y, sw = p.w || img.w - sx, sh = p.h || img.h - sy;
    if (sw <= 0 || sh <= 0) continue;
    // the size on the terminal: the source's own, or c columns and r rows (one of them keeps the ratio)
    let dw = sw, dh = sh;
    if (p.c && p.r) [dw, dh] = [p.c * cw, p.r * ch];
    else if (p.c) [dw, dh] = [p.c * cw, (p.c * cw * sh) / sw];
    else if (p.r) [dw, dh] = [(p.r * ch * sw) / sh, p.r * ch];
    lastRow = Math.max(lastRow, p.row + Math.ceil((p.Y + dh) / ch) - 1);
    const x = PAD + p.col * CELL_W + p.X * kx, y = BAR + PAD + (p.row - from) * CELL_H + p.Y * ky;
    const el = `<svg x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${(dw * kx).toFixed(2)}" height="${(dh * ky).toFixed(2)}" viewBox="${sx} ${sy} ${sw} ${sh}" preserveAspectRatio="none"><use href="#kitty${p.id}"/></svg>`;
    (p.z < 0 ? below : above).push(el);
  }
  return { defs: defs.join(""), below: below.join(""), above: above.join(""), lastRow };
}

// `styled` is the driver's { text, styles, kitty? }: per row, cells of [char, fg, bg, bold,
// reverse], and the kitty images on screen. `rows` picks the rows to draw ([from, to), default:
// the first through the last that holds anything); `title` goes on the window's bar.
export function toSvg(styled, { title = "meowcode", rows, cols } = {}) {
  const grid = styled.styles;
  const used = grid.map((row) => row.some(([ch, , bg]) => (ch && ch.trim()) || (bg && bg !== "default")));
  const lastImageRow = Math.min(grid.length - 1, kittySvg(styled.kitty, 0, 0).lastRow);
  const [from, to] = rows ?? [0, Math.max(used.lastIndexOf(true), lastImageRow) + 1];
  const images = kittySvg(styled.kitty, from, to);
  const width = cols ?? grid[0].length;
  const W = Math.round(width * CELL_W + PAD * 2), H = Math.round((to - from) * CELL_H + PAD * 2 + BAR);
  const back = [], fore = [], text = [];
  for (let r = from; r < to; r++) {
    const y = BAR + PAD + (r - from) * CELL_H;
    const row = grid[r].slice(0, width);
    // backgrounds, in runs of one colour
    for (let c = 0; c < row.length;) {
      const [, fg, bg, , rev] = row[c];
      const fill = rev ? colour(fg, TERM.fg) : colour(bg, null);
      let e = c + 1;
      while (e < row.length && (row[e][4] ? colour(row[e][1], TERM.fg) : colour(row[e][2], null)) === fill) e++;
      if (fill) back.push(`<rect x="${(PAD + c * CELL_W).toFixed(2)}" y="${y}" width="${((e - c) * CELL_W + 0.4).toFixed(2)}" height="${CELL_H + 0.4}" fill="${fill}"/>`);
      c = e;
    }
    // glyphs: block elements and lines as shapes, the rest as text in runs of one style
    let run = null;
    const flush = () => {
      if (!run) return;
      const s = run.chars.join("");
      const lead = s.length - s.trimStart().length, body = s.trim();
      if (body) {
        const x = PAD + (run.start + lead) * CELL_W;
        text.push(`<text x="${x.toFixed(2)}" y="${(y + CELL_H * 0.72).toFixed(2)}" fill="${run.fill}"${run.bold ? ' font-weight="700"' : ""} textLength="${(body.length * CELL_W).toFixed(2)}" lengthAdjust="spacing">${esc(body)}</text>`);
      }
      run = null;
    };
    for (let c = 0; c < row.length; c++) {
      const [ch, fg, bg, bold, rev] = row[c];
      const fill = rev ? colour(bg, TERM.bg) : colour(fg, TERM.fg);
      const drawn = ch && ch !== " " ? shapes(ch, PAD + c * CELL_W, y, fill) : null;
      if (drawn) { flush(); fore.push(...drawn); continue; }
      if (ch === "") continue; // the second cell of a wide character
      const key = `${fill}|${bold}`;
      if (run && run.key !== key && ch !== " ") flush();
      if (!run) run = { key, fill, bold, start: c, chars: [] };
      run.chars.push(ch || " ");
    }
    flush();
  }
  const dots = ["#f07a9a", "#e8c07a", "#8fd6a8"].map((f, i) => `<circle cx="${PAD + 6 + i * 20}" cy="${BAR / 2 + 3}" r="6" fill="${f}" opacity="0.85"/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">
${images.defs ? `<defs><clipPath id="screen"><rect x="${PAD}" y="${BAR + PAD}" width="${(width * CELL_W).toFixed(2)}" height="${(to - from) * CELL_H}"/></clipPath>${images.defs}</defs>\n` : ""}<rect width="${W}" height="${H}" rx="12" fill="${TERM.bg}"/>
<rect width="${W}" height="${BAR}" rx="12" fill="${TERM.chrome}"/><rect y="${BAR - 12}" width="${W}" height="12" fill="${TERM.chrome}"/>
${dots}<text x="${W / 2}" y="${BAR / 2 + 8}" fill="${TERM.dim}" text-anchor="middle" font-family="ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif" font-size="13">${esc(title)}</text>
<g shape-rendering="crispEdges">${back.join("")}${fore.filter((s) => s.startsWith("<rect")).join("")}</g>
${fore.filter((s) => s.startsWith("<path")).join("")}
${images.below ? `<g clip-path="url(#screen)">${images.below}</g>\n` : ""}<g font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,'DejaVu Sans Mono','Liberation Mono',monospace" font-size="${FONT}" xml:space="preserve">${text.join("")}</g>
${images.above ? `<g clip-path="url(#screen)">${images.above}</g>\n` : ""}</svg>
`;
}

// The screen's rows as text (for checking a capture before it is written).
export const textOf = (styled, [from, to] = [0, styled.styles.length]) => styled.text.split("\n").slice(from, to).join("\n");

// Writes docs/assets/<name>.svg and says so.
export function save(name, svg) {
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `${name}.svg`);
  fs.writeFileSync(file, svg);
  console.log(`wrote ${path.relative(REPO, file)} (${(svg.length / 1024).toFixed(1)} KB)`);
}

// The rows from the first that matches `first` to the last that matches `last` (inclusive), for
// a capture that shows only part of the screen.
export function rowsBetween(styled, first, last) {
  const lines = styled.text.split("\n");
  const a = lines.findIndex((l) => first.test(l));
  let b = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (last.test(lines[i])) { b = i; break; }
  if (a < 0 || b < a) throw new Error(`no rows between ${first} and ${last}:\n${styled.text}`);
  return [a, b + 1];
}
