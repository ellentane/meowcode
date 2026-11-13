// The cat's surfaces in desktop pixels. Everything here is pure geometry.
//
// A window's text grid is placed on the desktop (gridOf), the tops of its text blocks are found in
// a frame of cells (scanLedges) and followed when the frame scrolls (scrollShift). Each window is a
// room: its floor and its ledges as platforms in desktop pixels (roomOf). Where two windows meet
// side by side the cat can hop across when the other side is within reach, or claw up its own
// side to a neighbour that stands higher (neighbors): the windows' sides are what meet, the text
// inside each may be further apart (kitty's margins).
// Where one window sits right on top of another, the cat drops from the upper one into the lower
// and climbs from the lower one up into the upper (stacked), over the span both texts share. A brain
// works in one room at a time, in that room's own pixels (localWorld).
//
// Desktop pixels are physical pixels: Hyprland's layout pixels times the monitor's scale. At a
// fractional scale gridOf and the platforms' y values can be fractional; drawing snaps to whole
// pixels.

const GAP = 3; // blank cells that split one run of text from the next
const CAT = 64; // the cat's height in pixels: how far up it can hop
const NEAR = 40; // the most two windows' sides (their frames, else their text) may be apart and still be one open side
const OVERLAP = 4; // the most two grids may overlap: touching windows with negative padding do by a pixel
const MATCHES = 3; // unique rows that must agree for a scroll
const STRIP = 32; // the width past a side where the cat lands

// ---------------------------------------------------------------- the frame

// screen: { width, height, blank(x, y) }; keepOut: [{ y0, y1 }] rows (inclusive) that hold no ledge.
// -> [{ c0, c1, row }]: the cells of a run of text whose row above is blank over all of them.
export function scanLedges(screen, { keepOut = [], minCols } = {}) {
  const out = [];
  for (let row = 1; row < screen.height; row++) {
    if (keepOut.some((k) => k.y0 <= row && row <= k.y1)) continue;
    let x = 0;
    while (x < screen.width) {
      while (x < screen.width && screen.blank(x, row)) x++;
      if (x >= screen.width) break;
      const a = x;
      let b = x;
      let gap = 0;
      for (; x < screen.width && gap < GAP; x++) {
        if (screen.blank(x, row)) gap++;
        else {
          gap = 0;
          b = x;
        }
      }
      let start = -1;
      for (let c = a; c <= b + 1; c++) {
        const open = c <= b && screen.blank(c, row - 1);
        if (open && start < 0) start = c;
        if (!open && start >= 0) {
          if (c - start >= minCols) out.push({ c0: start, c1: c - 1, row });
          start = -1;
        }
      }
      x = b + 1;
    }
  }
  return out;
}

// How far the frame's rows moved up between two frames, from their per-row fingerprints: the
// smallest n (up to half the height) for which at least MATCHES rows of `next` are rows of `prev`
// n lower, and they are at least half of the rows of `prev` that could have moved up n, or 0. Only
// rows whose fingerprint is unique in `prev` count: blank and repeated rows match at any shift, so
// they say nothing, and a frame that did not move has no shift.
export function scrollShift(prev, next) {
  const h = next.length;
  if (prev.length === h && next.every((v, i) => v === prev[i])) return 0;
  const seen = new Map();
  for (const v of prev) seen.set(v, (seen.get(v) ?? 0) + 1);
  for (let n = 1; n <= Math.floor(h / 2); n++) {
    let same = 0;
    let candidates = 0;
    for (let i = 0; i < h - n; i++) {
      if (seen.get(prev[i + n]) !== 1) continue;
      candidates++;
      if (next[i] === prev[i + n]) same++;
    }
    if (same >= MATCHES && same * 2 >= candidates) return n;
  }
  return 0;
}

// ---------------------------------------------------------------- windows and rooms

// A window's text grid on the desktop. rect: { at: [x, y], size: [w, h] } in layout pixels;
// cell: the terminal's cell in physical pixels. The grid sits centred in the window, as kitty
// places it. -> { x, y, cols, rows, cell }
export function gridOf(rect, scale, { columns, rows, cell }) {
  const padX = Math.floor((rect.size[0] * scale - columns * cell.w) / 2);
  const padY = Math.floor((rect.size[1] * scale - rows * cell.h) / 2);
  return { x: rect.at[0] * scale + padX, y: rect.at[1] * scale + padY, cols: columns, rows, cell };
}

// view: { id, grid, ledges: [{ c0, c1, row }], floor, frame } -> the window as a room: the grid's
// span and its platforms, the floor first, then the ledges the whole cat fits on under the top.
// frame: the window's own sides in desktop px ({ x0, x1, y0, y1 }, y0 and y1 its top and bottom),
// around the grid, kept as `sides`; without one the grid's sides are the window's, and nothing is
// above or below it. A platform's y is the line the cat's feet are on. floor: the row the floor is
// on top of (the prompt box's rule; with none, the first row under what the window draws: the
// default renderer's frame is often shorter than the terminal, and nothing below it can be
// drawn); the floor is the top of that row, or the grid's bottom when that is higher.
export function roomOf({ id, grid, ledges, floor, frame }) {
  const { x, y, cols, rows, cell } = grid;
  const x1 = x + cols * cell.w - 1;
  const bottom = y + (floor > 0 ? Math.min(rows, floor) : rows) * cell.h;
  const platforms = [{ x0: x, x1, y: bottom }];
  // a ledge with less than a cat's height of window over it is no place to stand
  for (const l of ledges) if (l.row * cell.h >= CAT) platforms.push({ x0: x + l.c0 * cell.w, x1: x + (l.c1 + 1) * cell.w - 1, y: y + l.row * cell.h });
  const room = { id, x0: x, x1, top: y, bottom, platforms };
  if (Number.isFinite(frame?.x0) && Number.isFinite(frame?.x1) && frame.x1 > frame.x0) {
    room.sides = { x0: frame.x0, x1: frame.x1 };
    if (Number.isFinite(frame.y0) && Number.isFinite(frame.y1) && frame.y1 > frame.y0) Object.assign(room.sides, { y0: frame.y0, y1: frame.y1 });
  }
  return room;
}

// The highest platform at or under y in column x, or null.
export function surfaceBelow(room, x, y) {
  let best = null;
  for (const p of room.platforms) if (p.x0 <= x && x <= p.x1 && p.y >= y && (best === null || p.y < best)) best = p.y;
  return best;
}

// The lowest platform over y in column x (the nearest one going up), or null.
function surfaceAbove(room, x, y) {
  let best = null;
  for (const p of room.platforms) if (p.x0 <= x && x <= p.x1 && p.y < y && (best === null || p.y > best)) best = p.y;
  return best;
}

// The rooms the cat can get to from `room` with its feet at footY: { left, right }, each
// { id, land, gap } or null. A room is reachable when its window's near side is no more than NEAR
// past this room's window's (or overlapping it by up to OVERLAP), it reaches above the feet, and it
// has a surface under the first STRIP pixels past the side to land on. On foot: a surface that is
// a drop or no more than one cat height up (the room's floor no higher than that); land is the
// highest such. With none, by a climb ({ ..., climb: true }): up this room's side to the nearest
// surface above, when both windows have two cats' height over it (the cat, and its leap across).
// A room reached on foot comes before one reached by a climb, then the nearer window. gap is the px
// between the two rooms' texts (0 when they touch or overlap).
export function neighbors(rooms, room, footY) {
  const out = { left: null, right: null };
  const best = { left: Infinity, right: Infinity };
  for (const other of rooms) {
    if (other.id === room.id) continue;
    if (!(other.top <= footY - 1)) continue;
    for (const side of ["left", "right"]) {
      const right = side === "right";
      const [near, far] = [room.sides ?? room, other.sides ?? other];
      const gap = right ? far.x0 - (near.x1 + 1) : near.x0 - (far.x1 + 1);
      if (gap < -OVERLAP || gap > NEAR) continue;
      // over the strip past the side: the highest surface in a hop's reach, else the nearest above it
      let land = null;
      let up = null;
      for (let i = 0; i < STRIP; i++) {
        const x = right ? other.x0 + i : other.x1 - i;
        const s = other.bottom >= footY - CAT ? surfaceBelow(other, x, footY - CAT) : null;
        if (s !== null && (land === null || s < land)) land = s;
        const a = surfaceAbove(other, x, footY - CAT);
        if (a !== null && (up === null || a > up)) up = a;
      }
      const climb = land === null;
      if (climb && up !== null && up >= Math.max(room.top, other.top) + 2 * CAT) land = up;
      if (land === null) continue;
      // on foot before a climb, then the nearer window
      const rank = gap + (climb ? 2 * NEAR + OVERLAP : 0);
      if (rank >= best[side]) continue;
      best[side] = rank;
      out[side] = { id: other.id, land, gap: Math.max(0, right ? other.x0 - (room.x1 + 1) : room.x0 - (other.x1 + 1)), ...(climb ? { climb: true } : {}) };
    }
  }
  return out;
}

// The rooms right above and below `room`: { up, down }, each { id, x0, x1 } or null. One is when
// the windows' frames are no more than NEAR apart (or overlap by up to OVERLAP) one over the other,
// and their texts share at least a cat's width; x0..x1 is where the cat's middle can be to go
// through (the whole cat over both texts). The widest such span wins.
export function stacked(rooms, room) {
  const out = { up: null, down: null };
  const a = room.sides;
  if (!Number.isFinite(a?.y0)) return out;
  for (const other of rooms) {
    const b = other.sides;
    if (other.id === room.id || !Number.isFinite(b?.y0)) continue;
    const lo = Math.max(room.x0, other.x0);
    const hi = Math.min(room.x1, other.x1);
    if (hi - lo + 1 < CAT) continue;
    for (const [way, gap] of [
      ["down", b.y0 - (a.y1 + 1)],
      ["up", a.y0 - (b.y1 + 1)],
    ]) {
      if (gap < -OVERLAP || gap > NEAR) continue;
      const span = { id: other.id, x0: lo + CAT / 2, x1: hi - CAT / 2 + 1 };
      if (!out[way] || span.x1 - span.x0 > out[way].x1 - out[way].x0) out[way] = span;
    }
  }
  return out;
}

// ---------------------------------------------------------------- one room's own pixels

export const toLocal = (room, p) => ({ x: p.x - room.x0, y: p.y - room.top });
export const toDesktop = (room, p) => ({ x: p.x + room.x0, y: p.y + room.top });

// The room as a brain's world, its floor at y = height. exits: { left, right }, each { land } in
// room-local pixels or null, and { up, down }, each { x0, x1 } (where the middle goes through, room
// pixels) or null.
export function localWorld(room, exits) {
  return {
    width: room.x1 - room.x0 + 1,
    height: room.bottom - room.top,
    platforms: room.platforms.map((p) => ({ x0: p.x0 - room.x0, x1: p.x1 - room.x0, y: p.y - room.top })),
    exits,
    props: [],
  };
}
