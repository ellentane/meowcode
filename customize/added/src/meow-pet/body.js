// The cat's body: where it is and how it moves through a world of cells.
//
// A world is { width, height, platforms: [{ x0, x1, y }], props }. `y` is the row a foot stands
// on; the sprite's top row is y - 2 and its left column is x, so it covers x .. x + 8. The cat
// stands on a platform when its middle column is over it; the world's bottom row is always a floor.
// Positions are floats; the views round them when they draw. Pure: every call returns a new body.
// A world may have exits: { left, right } (a neighboring window on that side). Through an open
// side the cat can walk out; stepBody marks the body `exited: "left" | "right"` once all of it is
// past the edge. A closed side is a wall.

export const CAT_W = 9;
export const CAT_H = 3;
export const WALK = 5; // cells per second
export const RUN = 9;
export const GRAVITY = 40; // cells per second squared
export const MAX_STEP = 0.25; // seconds of physics per step, at most

const mid = (x) => x + Math.floor(CAT_W / 2);
const maxX = (world) => Math.max(0, world.width - CAT_W);
const floorY = (world) => Math.max(CAT_H - 1, world.height - 1);
// partly through an exit: it keeps the footing it had
const outside = (world, x) => x < 0 || x > maxX(world);

// The highest platform at or below the feet (row y) under the cat's middle column, or null.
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
  b.x = Math.min(Math.max(b.x, world.exits?.left ? -CAT_W + 1 : 0), world.exits?.right ? world.width - 1 : maxX(world));
  if (b.y < CAT_H - 1) {
    b.y = CAT_H - 1;
    if (b.vy < 0) b.vy = 0;
  }
  if (b.y >= floorY(world)) {
    b.y = floorY(world);
    b.grounded = true;
    b.vy = 0;
  } else if (b.grounded && platformBelow(world, b.x, b.y)?.y !== b.y) b.grounded = false;
  return b;
}

// intent: { walk: -1 | 0 | 1, run: boolean, jump: rows of apex (0 = none) }
export function stepBody(body, dt, world, intent) {
  dt = Math.min(Math.max(Number(dt) || 0, 0), MAX_STEP);
  const b = { ...body };
  const walk = Math.sign(intent?.walk ?? 0);
  if (walk) b.facing = walk > 0 ? "right" : "left";

  if (b.grounded) {
    b.vx = walk * (intent?.run ? RUN : WALK);
    if (intent?.jump > 0) {
      b.vy = -Math.sqrt(2 * GRAVITY * intent.jump);
      b.grounded = false;
    } else if (!outside(world, b.x) && platformBelow(world, b.x, b.y)?.y !== b.y && b.y < floorY(world)) {
      b.grounded = false; // its ledge went away
      b.vy = 0;
    }
  }

  const lo = world.exits?.left ? -CAT_W : 0;
  const hi = world.exits?.right ? world.width : maxX(world);
  b.x = Math.min(Math.max(b.x + b.vx * dt, lo), hi);
  if (world.exits?.right && b.x >= world.width) b.exited = "right";
  else if (world.exits?.left && b.x <= -CAT_W) b.exited = "left";

  if (!b.grounded) {
    const from = b.y;
    b.y += b.vy * dt + 0.5 * GRAVITY * dt * dt;
    b.vy += GRAVITY * dt;
    if (b.y < CAT_H - 1) {
      b.y = CAT_H - 1; // bumped its head on the top of the world
      b.vy = Math.max(b.vy, 0);
    }
    if (b.vy > 0) {
      // landing: the first platform the feet crossed on the way down
      const p = platformBelow(world, b.x, from);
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
}
