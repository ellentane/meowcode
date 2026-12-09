import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the one MEOWCODE_SRC names; every case skips without it
const SRC = process.env.MEOWCODE_SRC ? process.env.MEOWCODE_SRC : null;
const present = SRC !== null && fs.existsSync(`${SRC}/meow-mascot.js`);
const suite = present ? describe : describe.skip;
const {
  FACING,
  MASCOT_HEIGHT,
  MASCOT_WIDTH,
  NAMED_POSES,
  detectMascotStyle,
  gradientPartner,
  shimmerPaint,
  spriteCells,
  withShades,
} = present ? await import(`${SRC}/meow-mascot.js`) : { NAMED_POSES: {} };

// Every facing used by the turn / coin-hop sequences in the mascot renderer.
const SEQUENCE_FACINGS = [
  "right-12", "right-30", "right-55", "right-75", "edge",
  "back-105", "back-125", "back-150", "back",
  "left-75", "left-55", "left-30", "left-12",
];

const poses = [
  ...Object.keys(NAMED_POSES),
  ...["open", "left", "right", "closed", "wink", "shades"].flatMap((eyes) =>
    ["down", "up", "one-up"].flatMap((arms) =>
      ["both", "left", "right"].map((feet) => ({ eyes, arms, feet })),
    ),
  ),
  ...SEQUENCE_FACINGS.map((facing) => ({ facing })),
  // idle fidget: tail swish
  ...["both", "left", "right"].flatMap((feet) =>
    ["down", "up", "one-up"].map((arms) => ({ eyes: "open", arms, feet, tail: "up" })),
  ),
];
const STYLES = ["sextant", "quadrant"];

(present ? describe : describe.skip).each(STYLES)("%s sprite", (style) => {
  test.each(poses.map((p) => [JSON.stringify(p), p]))("%s is 9x3", (_, pose) => {
    const rows = spriteCells(pose, style);
    expect(rows).toHaveLength(MASCOT_HEIGHT);
    for (const row of rows) {
      expect(row).toHaveLength(MASCOT_WIDTH);
      for (const { ch } of row) expect(Bun.stringWidth(ch, { ambiguousIsNarrow: true })).toBe(1);
    }
  });

  test("front poses show their face in the middle row", () => {
    for (const [eyes, glyph] of [["open", "●"], ["closed", "‿"], ["left", "●"], ["wink", "‿"], ["shades", "■-ω-■"]]) {
      const middle = spriteCells({ eyes, arms: "down", feet: "both" }, style)[1];
      const face = middle.filter((c) => c.face).map((c) => c.ch).join("");
      expect(face).toContain(glyph);
      expect(face).toContain("ω");
    }
  });

  test("every sequence facing has its own art", () => {
    const fallback = JSON.stringify(spriteCells({ facing: "nope" }, style));
    for (const facing of SEQUENCE_FACINGS.filter((f) => f !== "right-12"))
      expect(JSON.stringify(spriteCells({ facing }, style))).not.toBe(fallback);
    if (style === "quadrant") for (const f of SEQUENCE_FACINGS) expect(FACING[f]).toBeDefined();
  });

  test("left turn frames mirror the right ones", () => {
    for (const a of ["12", "30", "55", "75"]) {
      const l = spriteCells({ facing: `left-${a}` }, style);
      const r = spriteCells({ facing: `right-${a}` }, style);
      expect(l.map((row) => row.map((c) => c.face))).toEqual(
        r.map((row) => row.map((c) => c.face).reverse()),
      );
    }
  });

  test("unknown poses fall back to the default cat", () => {
    expect(spriteCells("nope", style)).toEqual(spriteCells("default", style));
    expect(spriteCells({ facing: "nope" }, style)).toHaveLength(MASCOT_HEIGHT);
  });
});

suite("sextant art", () => {
  const glyphs = (pose) => spriteCells(pose, "sextant").map((r) => r.map((c) => c.ch).join(""));

  test("uses sextant glyphs outside the face", () => {
    const outline = spriteCells("default", "sextant").flat().filter((c) => !c.face && c.ch !== " ");
    expect(outline.some((c) => c.ch.codePointAt(0) >= 0x1fb00 && c.ch.codePointAt(0) <= 0x1fb3b)).toBe(true);
  });

  test("the tail swish changes only the tail column", () => {
    const rest = glyphs("default");
    const up = glyphs({ eyes: "open", arms: "down", feet: "both", tail: "up" });
    expect(up).not.toEqual(rest);
    for (let y = 0; y < MASCOT_HEIGHT; y++)
      expect([...up[y]].slice(0, -1)).toEqual([...rest[y]].slice(0, -1));
  });
});

suite("style detection", () => {
  test.each([
    [{ TERM: "xterm-kitty" }, "sextant"],
    [{ TERM: "tmux-256color", KITTY_WINDOW_ID: "3" }, "sextant"],
    [{ TERM: "xterm-ghostty" }, "sextant"],
    [{ TERM: "foot-extra" }, "sextant"],
    [{ TERM: "xterm-256color", TERM_PROGRAM: "WezTerm" }, "sextant"],
    [{ TERM: "xterm-256color", WT_SESSION: "x" }, "sextant"],
    [{ TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" }, "quadrant"],
    [{ TERM: "xterm-256color", TERM_PROGRAM: "vscode" }, "quadrant"],
    [{ TERM: "xterm-kitty", MEOW_MASCOT_STYLE: "quadrant" }, "quadrant"],
    [{ TERM: "dumb", MEOW_MASCOT_STYLE: "sextant" }, "sextant"],
  ])("%j -> %s", (env, style) => {
    expect(detectMascotStyle(env)).toBe(style);
  });
});

suite("colour", () => {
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

suite("yolo sunglasses", () => {
  test("a front pose in yolo mode wears them, even mid-blink", () => {
    expect(withShades("default", true).eyes).toBe("shades");
    expect(withShades({ eyes: "closed", arms: "up", feet: "left" }, true)).toEqual({ eyes: "shades", arms: "up", feet: "left" });
  });
  test("other modes and side-on turn frames keep their own faces", () => {
    expect(withShades("default", false)).toBe("default");
    expect(withShades({ facing: "right-30" }, true)).toEqual({ facing: "right-30" });
  });
});
