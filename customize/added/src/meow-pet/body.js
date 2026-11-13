// The cat's body: where it is and how it moves through a world of pixels.
//
// A world is { width, height, platforms: [{ x0, x1, y }], props }, in one room's own pixels. `y`
// is the line a foot stands on; the cat is a 64x64 box with its left at x and its feet on y, so it
// covers x .. x + 63 and y - 64 .. y - 1. The cat stands on a platform when its middle (x + 32) is
// over it; the line y = height is always a floor. Positions are floats; the views snap them when
// they draw. Pure: every call returns a new body.
// A world may have exits: { left, right }, each { land, gap, climb } (the y a neighboring room's
// surface is at, in this room's pixels, and the px of nothing between the two rooms' texts) or
// null. Through an open side the cat can walk out, on over this room's half of the gap; stepBody
// marks the body `exited: "left" | "right"` once its middle is half way across, hopping first
// when the land is higher than its feet, so that it is over the land when it comes down. The room
// it goes on in takes it where it is (`entering`: it isn't pulled inside until it has walked in).
// A closed side is a wall. An exit with `climb` is one whose land is out of a hop's reach: the side
// is a wall at its feet, and a cat that means to go out that way (intent.out) claws up it until
// its feet are over the land, lets go and leaps across (`through: "over"`).
// Exits may also go up and down: { up, down }, each { x0, x1 } (where its middle can be to go
// through) or null. intent.drop over the down span hops and falls through everything under it
// (`through: "down"`) and is `exited: "down"` once its middle is past the floor; intent.climb
// under the up span climbs straight up at CLIMB px/s, no gravity (`through: "up"`, `climb` the
// side of the world it claws, "left" or "right", or "up" away from both), and is `exited: "up"`
// once its middle is past the top. In the next room it goes on: `through: "from-above"` falls in
// through the top and lands as ever; `through: "from-below"` climbs on until it is up on the floor.
// intent.down on a ledge hops and lets itself down through that ledge to whatever is under it
// (`through: "ledge"`).

export const CAT_W = 64;
export const CAT_H = 64;
export const UX = 7; // px per old horizontal cell
export const UY = 21; // px per old row
export const WALK = 35; // px per second
export const RUN = 70;
export const GRAVITY = 900; // px per second squared
export const MAX_STEP = 0.25; // seconds of physics per step, at most

export const CLIMB = 110; // px per second up a side

const MID = CAT_W / 2;
const HOP_OVER = 12; // px the hop to a higher neighbor clears its land by
const DROP_HOP = 10; // px the little hop off the floor before the drop
const CLAW = 2; // px from a side that counts as at it, for a climb up that side
const OVER = 8; // px over a neighbor's land its feet are when it lets go of the side to leap across
const LEAP = 140; // px per second sideways in that leap
const inSpan = (span, x) => Boolean(span) && mid(x) >= span.x0 && mid(x) <= span.x1;
const mid = (x) => x + MID;
const maxX = (world) => Math.max(0, world.width - CAT_W);
const floorY = (world) => Math.max(CAT_H, world.height);
// partly through an exit: it keeps the footing it had
const outside = (world, x) => x < 0 || x > maxX(world);
// this room's half of the gap past an exit
const half = (exit) => (exit?.gap > 0 ? exit.gap / 2 : 0);
// The sides the body can go out by now, { left, right }, each the exit or null: one to climb to is
// open only to a cat that is leaping across from the top of its climb.
const openSides = (b, world) => {
  const open = (side) => {
    const e = world.exits?.[side];
    return e && (!e.climb || (b.through === "over" && !b.climb)) ? e : null;
  };
  return { left: open("left"), right: open("right") };
};
// how far left and right its box may go: through an open side, to half way across the gap
function reach(b, world) {
  const { left, right } = openSides(b, world);
  let lo = left ? -MID - half(left) : 0;
  let hi = right ? world.width - MID + half(right) : maxX(world);
  // just in from the room next door: it is where it is until it has walked inside
  if (b.entering) [lo, hi] = [Math.min(lo, b.x), Math.max(hi, b.x)];
  return { lo, hi, left, right };
}

// The highest platform at or below the feet (line y) under the cat's middle, or null.
export function platformBelow(world, x, y) {
  const m = mid(Math.round(x));
  let best = null;
  for (const p of world.platforms ?? []) {
    if (m < p.x0 || m > p.x1 || p.y < y - 1e-9) continue;
    if (!best || p.y < best.y) best = p;
  }
  return best;
}

// Puts a body back inside the world after the world changed (a resize, a ledge that scrolled away).
export function clampIntoWorld(body, world) {
  const b = { ...body };
  // an open side lets it stand part way out (it is walking through)
  const { lo, hi } = reach(b, world);
  b.x = Math.min(Math.max(b.x, lo), hi);
  // on its way through the top or the floor it may be past them
  const overTop = b.through === "from-above" || (b.through === "up" && world.exits?.up);
  const underFloor = b.through === "from-below" || (b.through === "down" && world.exits?.down);
  if (b.y < CAT_H && !overTop) {
    b.y = CAT_H;
    if (b.vy < 0) b.vy = 0;
  }
  if (underFloor) return b;
  if (b.y >= floorY(world)) land(b, floorY(world));
  else if (b.grounded && !outside(world, b.x) && platformBelow(world, b.x, b.y)?.y !== b.y) b.grounded = false;
  return b;
}

// The px of apex for a hop through the open exit it is walking into, or 0: once its front is at the
// side, timed so it is at the top, a little over the land, as its middle comes over the land there
// (past the gap), when that land is above its feet. A slow cat that would be handed on before then
// hops at the hand-over, higher, so it still comes down on the land.
function exitHop(b, world, walk, dt) {
  const side = walk > 0 ? "right" : walk < 0 ? "left" : null;
  const exit = side && openSides(b, world)[side];
  const land = exit?.land;
  if (!Number.isFinite(land) || land >= b.y - 2) return 0;
  const up = b.y - land + HOP_OVER;
  const front = walk > 0 ? world.width - (b.x + CAT_W) : b.x;
  const toSide = walk > 0 ? world.width - mid(b.x) : mid(b.x);
  const toLand = toSide + (exit.gap > 0 ? exit.gap : 0);
  const speed = Math.abs(b.vx);
  if (front > 0 || !(speed > 0)) return 0;
  if (toLand <= speed * Math.sqrt((2 * up) / GRAVITY)) return up;
  if (toSide + half(exit) > speed * dt) return 0;
  // about to be handed on: up over the land by the time it gets there, already coming down
  const t = toLand / speed;
  const v = (up + 0.5 * GRAVITY * t * t) / t;
  return (v * v) / (2 * GRAVITY);
}

// intent: { walk: -1 | 0 | 1, run: boolean, jump: px of apex (0 = none), vx?: px/s on the ground,
// drop, climb, down: boolean (through the floor, out the top, down off its ledge), out: boolean
// (it means to leave by the side it walks to) }
export function stepBody(body, dt, world, intent) {
  dt = Math.min(Math.max(Number(dt) || 0, 0), MAX_STEP);
  const b = { ...body };
  const walk = Math.sign(intent?.walk ?? 0);
  if (walk) b.facing = walk > 0 ? "right" : "left";

  // down into the window below, up into the one above
  if (b.grounded && intent?.drop && inSpan(world.exits?.down, b.x)) {
    b.grounded = false;
    b.vx = 0;
    b.vy = -Math.sqrt(2 * GRAVITY * DROP_HOP);
    b.through = "down";
  } else if (b.grounded && intent?.climb && inSpan(world.exits?.up, b.x)) {
    b.grounded = false;
    b.vx = 0;
    b.vy = -CLIMB;
    b.through = "up";
    b.climb = b.x <= CLAW ? "left" : b.x >= maxX(world) - CLAW ? "right" : "up";
    if (b.climb !== "up") b.facing = b.climb;
  } else if (b.grounded && intent?.down && b.y < floorY(world) && !outside(world, b.x)) {
    // down off its ledge: a little hop, then through it to whatever is under it
    b.grounded = false;
    b.vx = 0;
    b.vy = -Math.sqrt(2 * GRAVITY * DROP_HOP);
    b.through = "ledge";
    b.under = b.y;
  } else if (b.grounded && intent?.out && walk && !b.entering) {
    // at the side of a neighbor too high to hop to: up the side
    const side = walk > 0 ? "right" : "left";
    const exit = world.exits?.[side];
    if (exit?.climb && exit.land < b.y && (walk > 0 ? b.x >= maxX(world) - CLAW : b.x <= CLAW)) {
      b.grounded = false;
      b.x = walk > 0 ? maxX(world) : 0;
      b.vx = 0;
      b.vy = -CLIMB;
      b.through = "over";
      b.climb = side;
      b.facing = side;
    }
  }

  if (b.grounded) {
    b.vx = Number.isFinite(intent?.vx) ? intent.vx : walk * (intent?.run ? RUN : WALK);
    const jump = intent?.jump > 0 ? intent.jump : exitHop(b, world, walk, dt);
    if (jump > 0) {
      b.vy = -Math.sqrt(2 * GRAVITY * jump);
      b.grounded = false;
    } else if (!outside(world, b.x) && platformBelow(world, b.x, b.y)?.y !== b.y && b.y < floorY(world)) {
      b.grounded = false; // its ledge went away
      b.vy = 0;
    }
  }

  const { lo, hi, left, right } = reach(b, world);
  b.x = Math.min(Math.max(b.x + b.vx * dt, lo), hi);
  if (b.entering && !outside(world, b.x)) delete b.entering;
  // out once its middle is half way across the gap, going that way
  if (right && b.vx > 0 && mid(b.x) >= world.width + half(right)) b.exited = "right";
  else if (left && b.vx < 0 && mid(b.x) <= -half(left)) b.exited = "left";

  if (b.climb) {
    // climbing: straight up at its own pace, whatever speed it was left with
    b.vy = -CLIMB;
    b.y += b.vy * dt;
    if (b.through === "over") {
      const exit = world.exits?.[b.climb];
      if (!exit?.climb) {
        // the window it was climbing to went away: it lets go
        delete b.climb;
        delete b.through;
        b.vy = 0;
      } else if (b.y <= exit.land - OVER) {
        // its feet over the land: it lets go and leaps across, back at this height as its middle
        // comes over the land
        const t = (MID + (exit.gap > 0 ? exit.gap : 0) + 4) / LEAP;
        b.y = exit.land - OVER;
        b.vx = (b.climb === "right" ? 1 : -1) * LEAP;
        b.vy = (-GRAVITY * t) / 2;
        delete b.climb;
      }
    } else if (b.through !== "up") {
      if (b.y <= floorY(world)) land(b, floorY(world)); // up from the window below, onto the floor
    } else if (!world.exits?.up) {
      // its way up went away: it lets go
      delete b.climb;
      delete b.through;
      b.vy = 0;
    } else if (b.y - CAT_H / 2 <= 0) b.exited = "up";
  } else if (!b.grounded) {
    const fromAbove = b.through === "from-above";
    // the highest the feet were this step: the apex when it was passed, so a ledge at the very top
    // of a jump is still landed on
    const top = b.vy < 0 && b.vy + GRAVITY * dt > 0 ? Math.max(fromAbove ? -Infinity : CAT_H, b.y - (b.vy * b.vy) / (2 * GRAVITY)) : b.y;
    b.y += b.vy * dt + 0.5 * GRAVITY * dt * dt;
    b.vy += GRAVITY * dt;
    if (b.y < CAT_H && !fromAbove) {
      b.y = CAT_H; // bumped its head on the top of the world
      b.vy = Math.max(b.vy, 0);
    }
    if (b.through === "down" && world.exits?.down) {
      // falling through everything under it, out once its middle is past the floor
      if (b.y - CAT_H / 2 >= floorY(world)) b.exited = "down";
    } else if (b.vy > 0) {
      // landing: the first platform the feet crossed on the way down (under the ledge it let
      // itself down through)
      const p = platformBelow(world, b.x, b.under === undefined ? top : Math.max(top, b.under + 0.5));
      if (p && p.y <= b.y) land(b, p.y);
      else if (b.y >= floorY(world)) land(b, floorY(world));
    }
  }
  return b;
}

function land(b, y) {
  b.y = y;
  b.vy = 0;
  b.grounded = true;
  delete b.through;
  delete b.climb;
  delete b.under;
}
