// The cat's body (meow-pet/body.js): walking, hopping and landing on platforms in a world of cells.
// Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/body.js`);
const suite = present ? describe : describe.skip;
const { stepBody, platformBelow, clampIntoWorld } = present ? await import(`${SRC}/meow-pet/body.js`) : {};

const floor = { width: 80, height: 4, platforms: [{ x0: 0, x1: 79, y: 3 }], props: [] };
const still = { walk: 0, run: false, jump: 0 };

suite("stepBody", () => {
  test("walks 5 cells a second", () => {
    let b = { x: 10, y: 3, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 10; i++) b = stepBody(b, 0.1, floor, { walk: 1, run: false, jump: 0 });
    expect(b.x).toBeCloseTo(15, 0);
  });
  test("runs 9 cells a second and turns to face the way it goes", () => {
    let b = { x: 40, y: 3, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 10; i++) b = stepBody(b, 0.1, floor, { walk: -1, run: true, jump: 0 });
    expect(b.x).toBeCloseTo(31, 0);
    expect(b.facing).toBe("left");
  });
  test("a hop on the floor rises one row and lands on the floor", () => {
    let b = { x: 10, y: 3, vx: 0, vy: 0, facing: "right", grounded: true }, top = 3;
    b = stepBody(b, 0.05, floor, { walk: 0, run: false, jump: 1 });
    for (let i = 0; i < 40; i++) { b = stepBody(b, 0.05, floor, still); top = Math.min(top, b.y); }
    // positions are floats and drawing rounds: the drawn top row is one above the floor
    expect(Math.round(top)).toBe(2);
    expect(top).toBeGreaterThan(1.5);
    expect(b).toMatchObject({ y: 3, grounded: true });
  });
  test("a jump of 4 rows reaches a ledge 4 rows up", () => {
    const world = { width: 80, height: 20, platforms: [{ x0: 0, x1: 79, y: 19 }, { x0: 10, x1: 30, y: 15 }], props: [] };
    let b = { x: 14, y: 19, vx: 0, vy: 0, facing: "right", grounded: true };
    b = stepBody(b, 0.05, world, { walk: 0, run: false, jump: 4.5 });
    for (let i = 0; i < 40; i++) b = stepBody(b, 0.05, world, still);
    expect(b).toMatchObject({ y: 15, grounded: true });
  });
  test("never leaves the world", () => {
    let b = { x: 70, y: 3, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 50; i++) b = stepBody(b, 0.1, floor, { walk: 1, run: true, jump: 0 });
    expect(b.x).toBeLessThanOrEqual(80 - 9);
    for (let i = 0; i < 100; i++) b = stepBody(b, 0.1, floor, { walk: -1, run: true, jump: 0 });
    expect(b.x).toBe(0);
  });
  test("a long step moves no more than a quarter second's worth", () => {
    const b = stepBody({ x: 10, y: 3, vx: 0, vy: 0, facing: "right", grounded: true }, 5, floor, { walk: 1, run: false, jump: 0 });
    expect(b.x).toBeCloseTo(11.25, 5);
  });
  test("Review Focus 1: a shrunk world clamps a cat mid-jump and it lands", () => {
    let b = { x: 75, y: 1.5, vx: 3, vy: -2, facing: "right", grounded: false };
    const small = { ...floor, width: 40, platforms: [{ x0: 0, x1: 39, y: 3 }] };
    b = clampIntoWorld(b, small);
    for (let i = 0; i < 40; i++) b = stepBody(b, 0.05, small, still);
    expect(b.x).toBeLessThanOrEqual(31);
    expect(b).toMatchObject({ y: 3, grounded: true });
  });
  test("a world narrower than the cat keeps it at 0", () => {
    const tiny = { width: 5, height: 4, platforms: [{ x0: 0, x1: 4, y: 3 }], props: [] };
    const b = clampIntoWorld({ x: 30, y: 3, vx: 0, vy: 0, facing: "right", grounded: true }, tiny);
    expect(b.x).toBe(0);
  });
  test("falls to the next platform below when its ledge goes away", () => {
    const two = { width: 80, height: 20, platforms: [{ x0: 0, x1: 79, y: 19 }], props: [] };
    let b = { x: 10, y: 8, vx: 0, vy: 0, facing: "left", grounded: true };
    for (let i = 0; i < 40; i++) b = stepBody(b, 0.05, two, still);
    expect(b).toMatchObject({ y: 19, grounded: true });
  });
  test("a world with no platforms has a floor at its bottom row", () => {
    const bare = { width: 80, height: 10, platforms: [], props: [] };
    let b = { x: 10, y: 3, vx: 0, vy: 0, facing: "left", grounded: false };
    for (let i = 0; i < 40; i++) b = stepBody(b, 0.05, bare, still);
    expect(b).toMatchObject({ y: 9, grounded: true });
  });
  test("does not change the body it is given", () => {
    const b = { x: 10, y: 3, vx: 0, vy: 0, facing: "right", grounded: true };
    stepBody(b, 0.1, floor, { walk: 1, run: false, jump: 1 });
    expect(b).toEqual({ x: 10, y: 3, vx: 0, vy: 0, facing: "right", grounded: true });
  });
});

suite("platformBelow", () => {
  const world = { width: 80, height: 20, platforms: [{ x0: 0, x1: 79, y: 19 }, { x0: 10, x1: 30, y: 12 }], props: [] };
  test("the highest platform at or below the feet, under the cat's middle", () => {
    expect(platformBelow(world, 12, 5)).toEqual({ x0: 10, x1: 30, y: 12 });
    expect(platformBelow(world, 12, 13)).toEqual({ x0: 0, x1: 79, y: 19 });
    expect(platformBelow(world, 40, 5)).toEqual({ x0: 0, x1: 79, y: 19 });
  });
  test("nothing below means null", () => {
    expect(platformBelow({ ...world, platforms: [] }, 12, 5)).toBe(null);
  });
});

suite("exits", () => {
  const open = { ...floor, exits: { left: false, right: true } };
  test("walking off an open side leaves the world, and says which side", () => {
    let b = { x: 66, y: 3, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 40 && !b.exited; i++) b = stepBody(b, 0.1, open, { walk: 1, run: false, jump: 0 });
    expect(b.exited).toBe("right");
    expect(b.x).toBeGreaterThanOrEqual(80);
  });
  test("half way out it is still walking on the floor", () => {
    let b = { x: 66, y: 3, vx: 0, vy: 0, facing: "right", grounded: true };
    for (let i = 0; i < 20; i++) b = stepBody(b, 0.1, open, { walk: 1, run: false, jump: 0 });
    expect(b.x).toBeGreaterThan(71);
    expect(b.exited).toBeUndefined();
    expect(b).toMatchObject({ y: 3, grounded: true });
  });
  test("Review I3: a world change doesn't pull a cat back from an open side", () => {
    const b = clampIntoWorld({ x: 75, y: 3, vx: 5, vy: 0, facing: "right", grounded: true }, open);
    expect(b.x).toBe(75);
    expect(clampIntoWorld({ x: 75, y: 3, vx: 5, vy: 0, facing: "right", grounded: true }, floor).x).toBe(71);
  });
  test("an edge with no neighbor is a wall", () => {
    let b = { x: 10, y: 3, vx: 0, vy: 0, facing: "left", grounded: true };
    for (let i = 0; i < 40; i++) b = stepBody(b, 0.1, open, { walk: -1, run: false, jump: 0 });
    expect(b.x).toBe(0);
    expect(b.exited).toBeUndefined();
  });
});
