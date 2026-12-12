#!/usr/bin/env bun
// Draws docs/assets/cat-strip.svg: the cat's frames from the sprite sheet the build ships
// (customize/added/src/meow-pet/neko-sheet.json), painted by the same code that paints the kitty
// cat (neko.js) in the dark theme's colours, one SVG rect per run of same-coloured sprite pixels.
// The SVG scales without blurring, so the pixels stay pixels at any size.
//
//   bun tools/screens/sprite.js
import { frame, paint, palette, paintPix, N } from "../../customize/added/src/meow-pet/neko.js";
import { save } from "./lib.js";

// The dark theme's values for the two keys the cat reads (patch 13-theme-palette.js).
const pal = palette({ meow_body: "rgb(226,112,214)", subtle: "rgb(92,80,104)" });
const PX = 4; // screen px per sprite pixel
const GAP = 6; // sprite pixels between frames

// What the strip shows, left to right: [frame, edits, effect above it]
const STRIP = [
  ["sleep1", {}, "z"],
  ["groom2", {}, null],
  ["idle", { tail: 1 }, "heart"],
  ["alert", {}, null],
  ["E1", {}, null],
  ["E2", {}, null],
  ["idle", { shades: true, tail: 2 }, null],
];

const hex = ([r, g, b]) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;

// An RGBA image as rects, one per horizontal run of one colour and alpha, offset by (ox, oy) sprite px.
function rects({ w, h, rgba }, ox, oy, scale) {
  const out = [];
  for (let y = 0; y < h; y += scale) {
    for (let x = 0; x < w;) {
      const i = (y * w + x) * 4;
      const a = rgba[i + 3];
      if (!a) { x += scale; continue; }
      const key = rgba.slice(i, i + 4).join(",");
      let e = x + scale;
      while (e < w && rgba.slice((y * w + e) * 4, (y * w + e) * 4 + 4).join(",") === key) e += scale;
      const fill = hex([rgba[i], rgba[i + 1], rgba[i + 2]]);
      out.push(`<rect x="${(ox + x / scale) * PX}" y="${(oy + y / scale) * PX}" width="${((e - x) / scale) * PX}" height="${PX}" fill="${fill}"${a < 255 ? ` fill-opacity="${(a / 255).toFixed(2)}"` : ""}/>`);
      x = e;
    }
  }
  return out;
}

const parts = [];
const TOP = 9; // sprite px of room above the frames for the effects
STRIP.forEach(([name, edits, effect], i) => {
  const ox = i * (N + GAP);
  parts.push(...rects(paint(frame(name, edits), pal, { scale: 1 }), ox, TOP, 1));
  if (effect) {
    const pix = paintPix(effect, effect === "heart" ? [240, 120, 170] : pal.subtle, null, 1);
    parts.push(...rects(pix, ox + (effect === "z" ? 22 : 12), effect === "z" ? TOP + 6 : 0, 1));
  }
});
const W = (STRIP.length * (N + GAP) - GAP) * PX, H = (N + 2 + TOP) * PX;
save("cat-strip", `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="The Meowcode cat: asleep, grooming, purring, alert, running, and in yolo mode's sunglasses">
<g shape-rendering="crispEdges">${parts.join("")}</g>
</svg>
`);
