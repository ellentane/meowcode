import { describe, expect, test } from "bun:test";
import {
  FACING,
  MASCOT_HEIGHT,
  MASCOT_WIDTH,
  NAMED_POSES,
  gradientPartner,
  shimmerPaint,
  spriteCells,
} from "../src/meow-mascot.js";

// Every facing used by the turn / coin-hop sequences in chunk-smtm140g.js.
const SEQUENCE_FACINGS = [
  "right-12", "right-30", "right-55", "right-75", "edge",
  "back-105", "back-125", "back-150", "back",
  "left-75", "left-55", "left-30", "left-12",
];

const poses = [
  ...Object.keys(NAMED_POSES),
  ...["open", "left", "right", "closed", "wink"].flatMap((eyes) =>
    ["down", "up", "one-up"].flatMap((arms) =>
      ["both", "left", "right"].map((feet) => ({ eyes, arms, feet })),
    ),
  ),
  ...SEQUENCE_FACINGS.map((facing) => ({ facing })),
];

describe("sprite geometry", () => {
  test.each(poses.map((p) => [JSON.stringify(p), p]))("%s is 9x3", (_, pose) => {
    const rows = spriteCells(pose);
    expect(rows).toHaveLength(MASCOT_HEIGHT);
    for (const row of rows) {
      expect(row).toHaveLength(MASCOT_WIDTH);
      for (const { ch } of row) expect(Bun.stringWidth(ch, { ambiguousIsNarrow: true })).toBe(1);
    }
  });

  test("every sequence facing has art", () => {
    for (const f of SEQUENCE_FACINGS) expect(FACING[f]).toBeDefined();
  });

  test("left turn frames mirror the right ones", () => {
    for (const a of ["12", "30", "55", "75"]) {
      const l = spriteCells({ facing: `left-${a}` });
      const r = spriteCells({ facing: `right-${a}` });
      expect(l.map((row) => row.map((c) => c.face))).toEqual(
        r.map((row) => row.map((c) => c.face).reverse()),
      );
    }
  });

  test("unknown poses fall back to the default cat", () => {
    expect(spriteCells("nope")).toEqual(spriteCells("default"));
    expect(spriteCells({ facing: "nope" })).toHaveLength(MASCOT_HEIGHT);
  });
});

describe("colour", () => {
  const pink = { r: 226, g: 112, b: 214 };

  test("partner is more violet than the base", () => {
    const p = gradientPartner(pink);
    expect(p.b).toBeGreaterThan(p.r);
  });

  test("paint returns quantised rgb() strings", () => {
    const paint = shimmerPaint(pink, null);
    for (let y = 0; y < MASCOT_HEIGHT; y++)
      for (let x = 0; x < MASCOT_WIDTH; x++)
        expect(paint(x, y)).toMatch(/^rgb\((\d+),(\d+),(\d+)\)$/);
  });

  test("a full shimmer pass stays within a small colour budget", () => {
    const seen = new Set();
    for (let f = 0; f <= 22; f++) {
      const paint = shimmerPaint(pink, f / 22);
      for (let y = 0; y < MASCOT_HEIGHT; y++)
        for (let x = 0; x < MASCOT_WIDTH; x++) seen.add(paint(x, y));
    }
    expect(seen.size).toBeLessThan(200);
  });
});
