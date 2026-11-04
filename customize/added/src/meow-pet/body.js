// The cat's body: where it is and how it moves through a world of pixels.
//
// A world is { width, height, platforms: [{ x0, x1, y }], props }, in one room's own pixels. `y`
// is the line a foot stands on; the cat is a 64x64 box with its left at x and its feet on y, so it
// covers x .. x + 63 and y - 64 .. y - 1. The cat stands on a platform when its middle (x + 32) is
// over it; the line y = height is always a floor. Positions are floats; the views snap them when
// they draw. Pure: every call returns a new body.
// A world may have exits: { left, right }, each { land } (the y a neighboring room's surface is
// at, in this room's pixels) or null. Through an open side the cat can walk out; stepBody marks
// the body `exited: "left" | "right"` once its middle passes the edge, hopping first
// when the land is higher than its feet. A closed side is a wall.
// Exits may also go up and down: { up, down }, each { x0, x1 } (where its middle can be to go
// through) or null. intent.drop over the down span hops and falls through everything under it
// (`through: "down"`) and is `exited: "down"` once its middle is past the floor; intent.climb
// under the up span climbs straight up at CLIMB px/s, no gravity (`through: "up"`, `climb` the
// side of the world it claws, "left" or "right", or "up" away from both), and is `exited: "up"`
// once its middle is past the top. In the next room it goes on: `through: "from-above"` falls in
// through the top and lands as ever; `through: "from-below"` climbs on until it is up on the floor.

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
const inSpan = (span, x) => Boolean(span) && mid(x) >= span.x0 && mid(x) <= span.x1;
const mid = (x) => x + MID;
const maxX = (world) => Math.max(0, world.width - CAT_W);
const floorY = (world) => Math.max(CAT_H, world.height);
// partly through an exit: it keeps the footing it had
const outside = (world, x) => x < 0 || x > maxX(world);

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
  // an open side lets it stand part way out (it is walking through), its middle still inside
  b.x = Math.min(Math.max(b.x, world.exits?.left ? -MID + 1 : 0), world.exits?.right ? world.width - MID - 1 : maxX(world));
  // on its way through the top or the floor it may be past them
  const overTop = b.through === "from-above" || (b.through === "up" && world.exits?.up);
  const underFloor = b.through === "from-below" || (b.through === "down" && world.exits?.down);
  if (b.y < CAT_H && !overTop) {
    b.y = CAT_H;
    if (b.vy < 0) b.vy = 0;
  }
  if (underFloor) return b;
  if (b.y >= floorY(world)) {
    b.y = floorY(world);
    b.grounded = true;
    b.vy = 0;
  } else if (b.grounded && platformBelow(world, b.x, b.y)?.y !== b.y) b.grounded = false;
  return b;
}

// The px of apex for a hop through the open exit it is walking into, or 0: once its front is at the
// side, timed so it is at the top as its middle crosses, when the land there is above its feet.
function exitHop(b, world, walk) {
  const side = walk > 0 ? "right" : walk < 0 ? "left" : null;
  const land = side && world.exits?.[side]?.land;
  if (!Number.isFinite(land) || land >= b.y - 2) return 0;
  const apex = b.y - land + HOP_OVER;
  const front = walk > 0 ? world.width - (b.x + CAT_W) : b.x;
  const toSide = walk > 0 ? world.width - mid(b.x) : mid(b.x);
  return front <= 0 && toSide <= Math.abs(b.vx) * Math.sqrt((2 * apex) / GRAVITY) ? apex : 0;
}

// intent: { walk: -1 | 0 | 1, run: boolean, jump: px of apex (0 = none), vx?: px/s on the ground }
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
  }

  if (b.grounded) {
    b.vx = Number.isFinite(intent?.vx) ? intent.vx : walk * (intent?.run ? RUN : WALK);
    const jump = intent?.jump > 0 ? intent.jump : exitHop(b, world, walk);
    if (jump > 0) {
      b.vy = -Math.sqrt(2 * GRAVITY * jump);
      b.grounded = false;
    } else if (!outside(world, b.x) && platformBelow(world, b.x, b.y)?.y !== b.y && b.y < floorY(world)) {
      b.grounded = false; // its ledge went away
      b.vy = 0;
    }
  }

  const lo = world.exits?.left ? -MID : 0;
  const hi = world.exits?.right ? world.width - MID : maxX(world);
  b.x = Math.min(Math.max(b.x + b.vx * dt, lo), hi);
  if (world.exits?.right && mid(b.x) >= world.width) b.exited = "right";
  else if (world.exits?.left && mid(b.x) <= 0) b.exited = "left";

  if (b.climb) {
    // climbing: straight up at its own pace, whatever speed it was left with
    b.vy = -CLIMB;
    b.y += b.vy * dt;
    if (b.through !== "up") {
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
      // landing: the first platform the feet crossed on the way down
      const p = platformBelow(world, b.x, top);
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
}
