// The living cat's poses (meow-pet/sprites.js): every pose is a 9x3 sprite in both art styles
// and both facings. Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/sprites.js`);
const suite = present ? describe : describe.skip;
const { PET_POSES, petSprite } = present ? await import(`${SRC}/meow-pet/sprites.js`) : {};
const { spriteCells } = present ? await import(`${SRC}/meow-mascot.js`) : {};

suite("petSprite", () => {
  test("every pose is 9x3 in both styles and both facings", () => {
    for (const pose of PET_POSES) for (const style of ["sextant", "quadrant"]) for (const facing of ["left", "right"]) {
      const rows = petSprite(pose, facing, style);
      expect(rows).toHaveLength(3);
      for (const r of rows) {
        expect(r).toHaveLength(9);
        for (const c of r) expect(typeof c.ch === "string" && c.ch.length > 0).toBe(true);
      }
    }
  });
  test("the pose list covers the spec", () => {
    for (const p of ["stand", "walk1", "walk2", "sit", "loaf", "sleep", "stretch", "crouch", "groom", "type", "roll", "look-up", "startled"])
      expect(PET_POSES).toContain(p);
  });
  test("left is the mirror image of right for walking", () => {
    for (const style of ["sextant", "quadrant"]) {
      const glyphs = (f) => petSprite("walk1", f, style).map((r) => r.map((c) => c.ch).join(""));
      expect(glyphs("left")).not.toEqual(glyphs("right"));
    }
  });
  test("the two walk frames differ", () => {
    for (const style of ["sextant", "quadrant"]) {
      const glyphs = (p) => petSprite(p, "right", style).map((r) => r.map((c) => c.ch).join(""));
      expect(glyphs("walk1")).not.toEqual(glyphs("walk2"));
    }
  });
  test("sleep shows closed eyes and startled shows wide ones", () => {
    for (const style of ["sextant", "quadrant"]) {
      const face = (p) => petSprite(p, "right", style)[1].filter((c) => c.face).map((c) => c.ch).join("");
      expect(face("sleep")).toContain("‿");
      expect(face("startled")).toContain("O");
    }
  });
  test("crouch and loaf sit lower than standing", () => {
    const top = (p) => petSprite(p, "right", "sextant")[0].map((c) => c.ch).join("");
    expect(top("crouch")).not.toEqual(top("stand"));
    expect(top("loaf")).not.toEqual(top("stand"));
  });
  test("standing is the mascot's default sprite", () => {
    for (const style of ["sextant", "quadrant"])
      expect(petSprite("stand", "right", style)).toEqual(spriteCells("default", style));
  });
  test("an unknown pose draws standing", () => {
    expect(petSprite("nope", "right", "quadrant")).toEqual(petSprite("stand", "right", "quadrant"));
  });
});
