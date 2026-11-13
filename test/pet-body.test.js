// The cat's body (meow-pet/body.js): walking, hopping and landing on platforms in a world of pixels.
// Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/body.js`);
const suite = present ? describe : describe.skip;
const { stepBody, platformBelow, clampIntoWorld } = present ? await import(`${SRC}/meow-pet/body.js`) : {};

const floor = { width: 560, height: 84, platforms: [{ x0: 0, x1: 559, y: 84 }], props: [] };
const still = { walk: 0, run: false, jump: 0 };

suite("stepBody", () => {
  test("walks 35 px a second", () => {
    let b = { x: 70, y: 84, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 10; i++) b = stepBody(b, 0.1, floor, { walk: 1, run: false, jump: 0 });
    expect(b.x).toBeCloseTo(105, 5);
  });
  test("runs 70 px a second and turns to face the way it goes", () => {
    let b = { x: 280, y: 84, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 10; i++) b = stepBody(b, 0.1, floor, { walk: -1, run: true, jump: 0 });
    expect(b.x).toBeCloseTo(210, 5);
    expect(b.facing).toBe("left");
  });
  test("a numeric intent.vx replaces the walking speed on the ground", () => {
    let b = { x: 70, y: 84, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 10; i++) b = stepBody(b, 0.1, floor, { walk: 1, run: true, jump: 0, vx: 12 });
    expect(b.x).toBeCloseTo(82, 5);
    b = stepBody(b, 0.1, floor, { walk: 0, run: false, jump: 0, vx: -10 });
    expect(b.x).toBeCloseTo(81, 5);
    expect(b.facing).toBe("right");
  });
  test("a hop on the floor rises 21 px and lands on the floor", () => {
    const room = { width: 560, height: 210, platforms: [{ x0: 0, x1: 559, y: 210 }], props: [] };
    let b = { x: 70, y: 210, vx: 0, vy: 0, facing: "right", grounded: true }, top = 210;
    b = stepBody(b, 0.05, room, { walk: 0, run: false, jump: 21 });
    for (let i = 0; i < 40; i++) { b = stepBody(b, 0.05, room, still); top = Math.min(top, b.y); }
    expect(top).toBeGreaterThanOrEqual(210 - 21);
    expect(top).toBeLessThan(210 - 20);
    expect(b).toMatchObject({ y: 210, grounded: true });
  });
  test("a jump of 84 px reaches a ledge 84 px up", () => {
    const world = { width: 560, height: 420, platforms: [{ x0: 0, x1: 559, y: 420 }, { x0: 70, x1: 210, y: 336 }], props: [] };
    let b = { x: 98, y: 420, vx: 0, vy: 0, facing: "right", grounded: true };
    b = stepBody(b, 0.05, world, { walk: 0, run: false, jump: 84 });
    for (let i = 0; i < 40; i++) b = stepBody(b, 0.05, world, still);
    expect(b).toMatchObject({ y: 336, grounded: true });
  });
  test("a jump short of a ledge falls back to the floor", () => {
    const world = { width: 560, height: 420, platforms: [{ x0: 0, x1: 559, y: 420 }, { x0: 70, x1: 210, y: 336 }], props: [] };
    let b = { x: 98, y: 420, vx: 0, vy: 0, facing: "right", grounded: true };
    b = stepBody(b, 0.05, world, { walk: 0, run: false, jump: 80 });
    for (let i = 0; i < 40; i++) b = stepBody(b, 0.05, world, still);
    expect(b).toMatchObject({ y: 420, grounded: true });
  });
  test("never leaves the world", () => {
    let b = { x: 490, y: 84, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 50; i++) b = stepBody(b, 0.1, floor, { walk: 1, run: true, jump: 0 });
    expect(b.x).toBe(560 - 64);
    for (let i = 0; i < 100; i++) b = stepBody(b, 0.1, floor, { walk: -1, run: true, jump: 0 });
    expect(b.x).toBe(0);
  });
  test("a long step moves no more than a quarter second's worth", () => {
    const b = stepBody({ x: 70, y: 84, vx: 0, vy: 0, facing: "right", grounded: true }, 5, floor, { walk: 1, run: false, jump: 0 });
    expect(b.x).toBeCloseTo(78.75, 5);
  });
  test("Review Focus 1: a shrunk world clamps a cat mid-jump and it lands", () => {
    let b = { x: 525, y: 74, vx: 21, vy: -42, facing: "right", grounded: false };
    const small = { ...floor, width: 280, platforms: [{ x0: 0, x1: 279, y: 84 }] };
    b = clampIntoWorld(b, small);
    for (let i = 0; i < 40; i++) b = stepBody(b, 0.05, small, still);
    expect(b.x).toBeLessThanOrEqual(280 - 64);
    expect(b).toMatchObject({ y: 84, grounded: true });
  });
  test("a world narrower than the cat keeps it at 0", () => {
    const tiny = { width: 35, height: 84, platforms: [{ x0: 0, x1: 34, y: 84 }], props: [] };
    const b = clampIntoWorld({ x: 210, y: 84, vx: 0, vy: 0, facing: "right", grounded: true }, tiny);
    expect(b.x).toBe(0);
  });
  test("its head stays inside the top of the world", () => {
    const b = clampIntoWorld({ x: 70, y: 20, vx: 0, vy: -50, facing: "right", grounded: false }, { ...floor, height: 420 });
    expect(b).toMatchObject({ y: 64, vy: 0 });
  });
  test("falls to the next platform below when its ledge goes away", () => {
    const two = { width: 560, height: 420, platforms: [{ x0: 0, x1: 559, y: 420 }], props: [] };
    let b = { x: 70, y: 168, vx: 0, vy: 0, facing: "left", grounded: true };
    for (let i = 0; i < 40; i++) b = stepBody(b, 0.05, two, still);
    expect(b).toMatchObject({ y: 420, grounded: true });
  });
  test("a world with no platforms has a floor at its height", () => {
    const bare = { width: 560, height: 210, platforms: [], props: [] };
    let b = { x: 70, y: 84, vx: 0, vy: 0, facing: "left", grounded: false };
    for (let i = 0; i < 40; i++) b = stepBody(b, 0.05, bare, still);
    expect(b).toMatchObject({ y: 210, grounded: true });
  });
  test("does not change the body it is given", () => {
    const b = { x: 70, y: 84, vx: 0, vy: 0, facing: "right", grounded: true };
    stepBody(b, 0.1, floor, { walk: 1, run: false, jump: 21 });
    expect(b).toEqual({ x: 70, y: 84, vx: 0, vy: 0, facing: "right", grounded: true });
  });
});

suite("platformBelow", () => {
  const world = { width: 560, height: 420, platforms: [{ x0: 0, x1: 559, y: 420 }, { x0: 70, x1: 210, y: 252 }], props: [] };
  test("the highest platform at or below the feet, under the cat's middle", () => {
    expect(platformBelow(world, 84, 105)).toEqual({ x0: 70, x1: 210, y: 252 });
    expect(platformBelow(world, 84, 273)).toEqual({ x0: 0, x1: 559, y: 420 });
    expect(platformBelow(world, 280, 105)).toEqual({ x0: 0, x1: 559, y: 420 });
    // the middle is x + 32: 38 + 32 is the ledge's first pixel, 37 + 32 is past it
    expect(platformBelow(world, 38, 105).y).toBe(252);
    expect(platformBelow(world, 37, 105).y).toBe(420);
  });
  test("nothing below means null", () => {
    expect(platformBelow({ ...world, platforms: [] }, 84, 105)).toBe(null);
  });
});

suite("exits", () => {
  const open = { ...floor, exits: { left: null, right: { land: 84 } } };
  test("walks out through an open exit when its middle passes the edge", () => {
    let b = { x: 462, y: 84, vx: 0, vy: 0, facing: "right", grounded: true };
    let before = b;
    for (let i = 0; i < 40 && !b.exited; i++) {
      before = b;
      b = stepBody(b, 0.1, open, { walk: 1, run: false, jump: 0 });
    }
    expect(b.exited).toBe("right");
    expect(before.x + 32).toBeLessThan(560);
    expect(b.x + 32).toBeGreaterThanOrEqual(560);
  });
  test("part way out it is still walking on the floor", () => {
    let b = { x: 462, y: 84, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 15; i++) b = stepBody(b, 0.1, open, { walk: 1, run: false, jump: 0 });
    expect(b.x + 64).toBeGreaterThan(560);
    expect(b.exited).toBeUndefined();
    expect(b).toMatchObject({ y: 84, grounded: true });
  });
  test("hops up to a neighbour's higher land", () => {
    const step = { width: 560, height: 210, platforms: [{ x0: 0, x1: 559, y: 210 }], props: [], exits: { left: null, right: { land: 150 } } };
    for (const run of [false, true]) {
      let b = { x: 400, y: 210, vx: 0, vy: 0, facing: "right", grounded: true }, top = 210;
      for (let i = 0; i < 300 && !b.exited; i++) {
        b = stepBody(b, 0.02, step, { walk: 1, run, jump: 0 });
        top = Math.min(top, b.y);
      }
      expect(b.exited).toBe("right");
      // the apex is 12 px over the land, and the cat is still above the land as it goes
      expect(top).toBeCloseTo(150 - 12, 0);
      expect(b.y).toBeLessThan(150);
    }
  });
  test("does not hop for a neighbour's land at or below its feet", () => {
    const down = { ...floor, exits: { left: null, right: { land: 120 } } };
    let b = { x: 462, y: 84, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 40 && !b.exited; i++) {
      b = stepBody(b, 0.1, down, { walk: 1, run: false, jump: 0 });
      expect(b).toMatchObject({ y: 84, grounded: true });
    }
    expect(b.exited).toBe("right");
  });
  test("Review I3: a world change doesn't pull a cat back from an open side", () => {
    const b = clampIntoWorld({ x: 520, y: 84, vx: 35, vy: 0, facing: "right", grounded: true }, open);
    expect(b.x).toBe(520);
    expect(clampIntoWorld({ x: 520, y: 84, vx: 35, vy: 0, facing: "right", grounded: true }, floor).x).toBe(496);
  });
  test("an edge with no neighbor is a wall", () => {
    let b = { x: 70, y: 84, vx: 0, vy: 0, facing: "left", grounded: true };
    for (let i = 0; i < 40; i++) b = stepBody(b, 0.1, open, { walk: -1, run: false, jump: 0 });
    expect(b.x).toBe(0);
    expect(b.exited).toBeUndefined();
  });
  // The two rooms' texts are apart (terminal margins, the gap between the windows): each room has
  // its half of that, and the cat walks every pixel of it.
  const wide = { ...floor, exits: { left: null, right: { land: 84, gap: 40 } } };
  test("it walks on over its half of the gap, and is out once its middle is half way across, going that way", () => {
    let b = { x: 500, y: 84, vx: 0, vy: 0, facing: "right", grounded: true };
    let before = b;
    for (let i = 0; i < 400 && !b.exited; i++) {
      before = b;
      b = stepBody(b, 1 / 30, wide, { walk: 1, run: true, jump: 0 });
      expect(b.x - before.x).toBeLessThanOrEqual(70 / 30 + 1e-9);
      expect(b).toMatchObject({ y: 84, grounded: true });
    }
    expect(b.exited).toBe("right");
    expect(before.x + 32).toBeLessThan(560 + 20);
    expect(b.x + 32).toBeGreaterThanOrEqual(560 + 20);
    // coming the other way over the same line it is not sent straight back
    const back = stepBody({ x: 560 + 20 - 32, y: 84, vx: 0, vy: 0, facing: "left", grounded: true }, 1 / 30, wide, { walk: -1, run: true, jump: 0 });
    expect(back.exited).toBeUndefined();
    expect(back.x).toBeLessThan(560 + 20 - 32);
  });
  test("just in from the room next door it is where it is, and walks in from there", () => {
    // no way back to that room from here: still it isn't pulled inside
    let b = clampIntoWorld({ x: -52, y: 84, vx: 70, vy: 0, facing: "right", grounded: true, entering: true }, floor);
    expect(b).toMatchObject({ x: -52, grounded: true, entering: true });
    for (let i = 0; i < 30; i++) {
      const next = stepBody(b, 1 / 30, floor, { walk: 1, run: true, jump: 0 });
      expect(next.x - b.x).toBeLessThanOrEqual(70 / 30 + 1e-9);
      expect(next).toMatchObject({ y: 84, grounded: true });
      b = next;
    }
    expect(b.x).toBeGreaterThan(0);
    expect(b.entering).toBeUndefined();
    // inside, that side is a wall again
    for (let i = 0; i < 60; i++) b = stepBody(b, 1 / 30, floor, { walk: -1, run: true, jump: 0 });
    expect(b.x).toBe(0);
    // and without having just come in, a world change puts it inside
    expect(clampIntoWorld({ x: -52, y: 84, vx: 0, vy: 0, facing: "right", grounded: true }, floor).x).toBe(0);
  });
  // the room next door, 40 px of gap away, its land at `land` in this room's pixels
  const nextDoor = (land) => ({ width: 560, height: 600, platforms: [{ x0: 0, x1: 559, y: 600 }, { x0: 0, x1: 559, y: land }], props: [] });
  const goOn = (b, land, intent) => {
    const { exited, ...rest } = b;
    let n = { ...rest, x: b.x - 560 - 40, entering: true };
    for (let i = 0; i < 300 && !n.grounded; i++) n = stepBody(n, 1 / 30, nextDoor(land), intent);
    return n;
  };
  test("a hop to a higher land carries it over the gap: it comes down on the land, at a walk or a run", () => {
    const step = { width: 560, height: 210, platforms: [{ x0: 0, x1: 559, y: 210 }], props: [], exits: { left: null, right: { land: 150, gap: 40 } } };
    for (const run of [false, true]) {
      let b = { x: 400, y: 210, vx: 0, vy: 0, facing: "right", grounded: true };
      for (let i = 0; i < 600 && !b.exited; i++) b = stepBody(b, 1 / 30, step, { walk: 1, run, jump: 0 });
      expect(b.exited).toBe("right");
      expect(b.grounded).toBe(false);
      const there = goOn(b, 150, { walk: 1, run, jump: 0 });
      expect(there).toMatchObject({ y: 150, grounded: true });
      expect(there.x + 32).toBeGreaterThanOrEqual(0);
    }
  });
  test("a neighbour too high to hop to: it claws up the side until its feet are over the land, leaps the gap and comes down on it", () => {
    const high = { width: 560, height: 600, platforms: [{ x0: 0, x1: 559, y: 600 }], props: [], exits: { left: null, right: { land: 300, gap: 40, climb: true } } };
    const out = { walk: 1, run: true, jump: 0, out: true };
    let b = { x: 400, y: 600, vx: 0, vy: 0, facing: "right", grounded: true };
    const climbed = [];
    for (let i = 0; i < 600 && !b.exited; i++) {
      b = stepBody(b, 1 / 30, high, out);
      if (b.climb) climbed.push(b);
    }
    // up the side, flush against it, at the climb's pace, to a little over the land
    expect(climbed.length).toBeGreaterThan(60);
    expect(climbed.every((c) => c.x === 496 && c.climb === "right" && c.through === "over" && c.facing === "right")).toBe(true);
    expect(climbed.every((c, i) => i === 0 || Math.abs(climbed[i - 1].y - c.y - 110 / 30) < 1e-6)).toBe(true);
    expect(climbed.at(-1).y).toBeGreaterThan(300 - 8);
    expect(b.exited).toBe("right");
    expect(b.y).toBeLessThan(300);
    const there = goOn(b, 300, out);
    expect(there).toMatchObject({ y: 300, grounded: true });
    expect(there.through).toBeUndefined();
    expect(there.x + 32).toBeGreaterThanOrEqual(0);
  });
  test("it climbs to a neighbour only when it means to leave that way; else the side is a wall", () => {
    const high = { width: 560, height: 600, platforms: [{ x0: 0, x1: 559, y: 600 }], props: [], exits: { left: null, right: { land: 300, gap: 40, climb: true } } };
    let b = { x: 400, y: 600, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 200; i++) b = stepBody(b, 1 / 30, high, { walk: 1, run: true, jump: 0 });
    expect(b).toMatchObject({ x: 496, y: 600, grounded: true });
    expect(b.exited).toBeUndefined();
    // the window it was climbing to goes away: it lets go and is back on the floor
    for (let i = 0; i < 30; i++) b = stepBody(b, 1 / 30, high, { walk: 1, run: true, jump: 0, out: true });
    expect(b.climb).toBe("right");
    for (let i = 0; i < 60; i++) b = stepBody(b, 1 / 30, { ...high, exits: { left: null, right: null } }, { walk: 0 });
    expect(b).toMatchObject({ y: 600, grounded: true });
    expect(b.climb).toBeUndefined();
    expect(b.through).toBeUndefined();
  });
});

suite("down off a ledge", () => {
  const shelves = { width: 560, height: 400, platforms: [{ x0: 0, x1: 559, y: 400 }, { x0: 0, x1: 559, y: 200 }, { x0: 0, x1: 559, y: 300 }], props: [] };
  const settle = (b, intent) => {
    for (let i = 0; i < 200 && (i === 0 || !b.grounded); i++) b = stepBody(b, 1 / 30, shelves, intent);
    return b;
  };
  test("a hop, then through the ledge it stood on to the next thing under it, one at a time", () => {
    let b = { x: 100, y: 200, vx: 0, vy: 0, facing: "right", grounded: true };
    const first = stepBody(b, 1 / 30, shelves, { down: true });
    expect(first).toMatchObject({ grounded: false, through: "ledge", x: 100 });
    expect(first.vy).toBeLessThan(0);
    b = settle(b, { down: true });
    expect(b).toMatchObject({ x: 100, y: 300, grounded: true });
    expect(b.through).toBeUndefined();
    b = settle(b, { down: true });
    expect(b).toMatchObject({ x: 100, y: 400, grounded: true });
    // on the floor there is nowhere down to go
    expect(stepBody(b, 1 / 30, shelves, { down: true })).toMatchObject({ y: 400, grounded: true });
  });
});

// Down into the window below and up into the one above: the floor opens over the span the window
// below shares (exits.down), the top over the span the one above shares (exits.up).
suite("through the floor and the top", () => {
  const tall = { width: 560, height: 400, platforms: [{ x0: 0, x1: 559, y: 400 }, { x0: 0, x1: 300, y: 200 }], props: [] };
  const below = { ...tall, exits: { left: null, right: null, up: null, down: { x0: 100, x1: 400 } } };
  const above = { ...tall, exits: { left: null, right: null, up: { x0: 32, x1: 528 }, down: null } };
  const run = (b, world, intent, until, steps = 400) => {
    for (let i = 0; i < steps && !until(b); i++) b = stepBody(b, 0.02, world, intent);
    return b;
  };

  test("a drop over the window below falls through the floor, and out once its middle is past it", () => {
    let b = { x: 300, y: 400, vx: 0, vy: 0, facing: "right", grounded: true };
    b = stepBody(b, 0.02, below, { walk: 0, drop: true });
    expect(b).toMatchObject({ grounded: false, through: "down" });
    let last = b;
    b = run(b, below, {}, (x) => (last = x).exited);
    expect(b.exited).toBe("down");
    expect(b.y - 32).toBeGreaterThanOrEqual(400);
    expect(b.grounded).toBe(false);
  });

  test("a drop from a ledge falls through the text under it as well", () => {
    let b = { x: 150, y: 200, vx: 0, vy: 0, facing: "right", grounded: true };
    b = run(stepBody(b, 0.02, below, { drop: true }), below, {}, (x) => x.exited || x.grounded);
    expect(b.exited).toBe("down");
  });

  test("no drop where the floor doesn't open, nor without a window below", () => {
    const b = { x: 450, y: 400, vx: 0, vy: 0, facing: "right", grounded: true };
    expect(stepBody(b, 0.02, below, { drop: true })).toMatchObject({ grounded: true });
    expect(stepBody({ ...b, x: 150 }, 0.02, tall, { drop: true })).toMatchObject({ grounded: true });
  });

  test("a climb at the left side claws up that side, steadily, and is out once its middle passes the top", () => {
    let b = { x: 0, y: 400, vx: 0, vy: 0, facing: "left", grounded: true };
    b = stepBody(b, 0.02, above, { climb: true });
    expect(b).toMatchObject({ grounded: false, through: "up", climb: "left", x: 0 });
    const y0 = b.y;
    b = stepBody(b, 0.5, above, {});
    expect(y0 - b.y).toBeCloseTo(0.25 * 110, 5); // a step is a quarter second at most; no gravity
    b = run(b, above, {}, (x) => x.exited);
    expect(b.exited).toBe("up");
    expect(b.y - 32).toBeLessThanOrEqual(0);
    expect(b.x).toBe(0);
  });

  test("at the right side it claws that side, in the middle it runs up", () => {
    const at = (x) => stepBody({ x, y: 400, vx: 0, vy: 0, facing: "right", grounded: true }, 0.02, above, { climb: true }).climb;
    expect(at(560 - 64)).toBe("right");
    expect(at(200)).toBe("up");
    // out of the span: no climb
    expect(stepBody({ x: 0, y: 400, vx: 0, vy: 0, facing: "right", grounded: true }, 0.02, { ...above, exits: { up: { x0: 100, x1: 300 } } }, { climb: true }).grounded).toBe(true);
  });

  test("a climb whose way up goes away lets go and falls back", () => {
    let b = stepBody({ x: 0, y: 400, vx: 0, vy: 0, facing: "left", grounded: true }, 0.02, above, { climb: true });
    b = stepBody(b, 0.25, above, {});
    b = run(b, tall, {}, (x) => x.grounded);
    expect(b).toMatchObject({ grounded: true, y: 400 });
    expect(b.climb).toBeUndefined();
    expect(b.through).toBeUndefined();
  });

  test("coming up from the window below it climbs on until it is up on the floor", () => {
    let b = { x: 0, y: 470, vx: 0, vy: -110, facing: "left", grounded: false, through: "from-below", climb: "left" };
    expect(clampIntoWorld(b, below).y).toBe(470); // below the floor, still climbing
    b = run(b, below, {}, (x) => x.grounded);
    expect(b).toMatchObject({ grounded: true, y: 400, x: 0 });
    expect(b.through).toBeUndefined();
    expect(b.climb).toBeUndefined();
  });

  test("dropping in from the window above it falls in through the top and lands on the first ledge under it", () => {
    let b = { x: 150, y: -40, vx: 0, vy: 150, facing: "right", grounded: false, through: "from-above" };
    expect(clampIntoWorld(b, above).y).toBe(-40);
    b = stepBody(b, 0.02, above, {});
    expect(b.y).toBeLessThan(64); // no bump on the top
    b = run(b, above, {}, (x) => x.grounded);
    expect(b).toMatchObject({ grounded: true, y: 200 });
    expect(b.through).toBeUndefined();
  });
});

// Review of the climbing branch: a way through never outlives the trip
suite("on the way through, after the review", () => {
  const room = { width: 560, height: 400, platforms: [{ x0: 0, x1: 559, y: 400 }], props: [] };
  test("1: a climb goes on at its own pace whatever speed it was left with", () => {
    const world = { ...room, exits: { up: { x0: 32, x1: 528 } } };
    const b = stepBody({ x: 0, y: 300, vx: 0, vy: 0, facing: "left", grounded: false, through: "up", climb: "left" }, 0.1, world, {});
    expect(b.y).toBeCloseTo(300 - 11, 5);
  });
  test("3: put down on the floor or a ledge by a world change, it is no longer on its way through", () => {
    const down = clampIntoWorld({ x: 100, y: 450, vx: 0, vy: 300, facing: "left", grounded: false, through: "down" }, room);
    expect(down).toMatchObject({ grounded: true, y: 400 });
    expect(down.through).toBeUndefined();
    const climbing = clampIntoWorld({ x: 0, y: 450, vx: 0, vy: -110, facing: "left", grounded: false, through: "up", climb: "left" }, room);
    expect(climbing.through).toBeUndefined();
    expect(climbing.climb).toBeUndefined();
  });
});
