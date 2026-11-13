// The neko sprite (meow-pet/neko.js): the role-grid sheet, its idle-life edits, and painting it in
// the theme's colours. Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/neko.js`);
const suite = present ? describe : describe.skip;
const { FRAMES, ROLE, N, SCALE, frame, foot, place, palette, paint, paintPix, hitMask, poseFrame, PIX, GLYPH } = present ? await import(`${SRC}/meow-pet/neko.js`) : {};

const pal = () => palette({ meow_body: "rgb(226,112,214)" });
const near = (a, b, d) => a.every((v, i) => Math.abs(v - b[i]) <= d);

suite("the sheet", () => {
  test("has the 31 frames, 32x32, roles 0-15 only", () => {
    expect(FRAMES).toHaveLength(31);
    for (const name of FRAMES) {
      const g = frame(name);
      expect(g).toHaveLength(N);
      for (const row of g) {
        expect(row).toHaveLength(N);
        expect(row.every((v) => Number.isInteger(v) && v >= 0 && v <= 15)).toBe(true);
      }
    }
  });
  test("W frames mirror E frames", () => {
    for (const [w, e] of [["W1", "E1"], ["SW1", "SE1"], ["NW1", "NE1"], ["wallW1", "wallE1"]]) {
      const a = frame(w), b = frame(e);
      expect(a).toEqual(b.map((row) => row.slice().reverse()));
    }
  });
  test("foot rows match the brainstorm", () => {
    expect(["E1", "E2", "SE1", "S1", "idle", "wallE1"].map(foot)).toEqual([25, 26, 29, 30, 28, 26]);
  });
  test("frame hands out a fresh copy", () => {
    frame("idle")[0][0] = 99;
    expect(frame("idle")[0][0]).toBe(0);
  });
});

suite("frame edits", () => {
  const has = (g, ...roles) => g.some((row) => row.some((v) => roles.includes(v)));
  test("blink closes the eyes", () => {
    expect(has(frame("idle"), ROLE.EYE, ROLE.SHINE)).toBe(true);
    expect(has(frame("idle", { blink: true }), ROLE.EYE, ROLE.SHINE)).toBe(false);
  });
  test("the sitting tail swishes through three shapes", () => {
    const tails = [0, 1, 2].map((tail) => JSON.stringify(frame("idle", { tail })));
    expect(new Set(tails).size).toBe(3);
  });
  test("shades put dark glasses over the eyes", () => {
    expect(has(frame("idle", { shades: true }), ROLE.SHADES)).toBe(true);
  });
});

suite("paint", () => {
  test("is whole pixels at the scale", () => {
    const img = paint(frame("E1"), pal());
    expect([img.w, img.h]).toEqual([64, 68]);
    expect(img.rgba).toHaveLength(64 * 68 * 4);
    const at = (x, y) => [...img.rgba.slice((y * img.w + x) * 4, (y * img.w + x) * 4 + 4)].join();
    let ragged = 0;
    for (let y = 0; y < img.h; y += 2) for (let x = 0; x < img.w; x += 2)
      if ([at(x + 1, y), at(x, y + 1), at(x + 1, y + 1)].some((c) => c !== at(x, y))) ragged++;
    expect(ragged).toBe(0);
  });
  test("colours come from the theme", () => {
    // a FILL pixel is the body colour mixed toward the partner by its place in the sprite
    const g = frame("idle"), at = (img, x, y) => [...img.rgba.slice((y * 2 * img.w + x * 2) * 4, (y * 2 * img.w + x * 2) * 4 + 3)];
    const [x, y] = [11, 7], u = (x + y * 1.3) / 85;
    expect(g[y][x]).toBe(ROLE.FILL);
    const p = pal(), want = p.body.map((v, i) => v + (p.partner[i] - v) * u);
    expect(near(at(paint(g, p), x, y), want, 1)).toBe(true);
    const orange = palette({ meow_body: "rgb(240,150,60)" });
    expect(near(at(paint(g, orange), x, y), orange.body.map((v, i) => v + (orange.partner[i] - v) * u), 1)).toBe(true);
    expect(paint(g, p).rgba[((y * 2 * 64) + x * 2) * 4 + 3]).toBe(255);
  });
  test("an ANSI theme paints without throwing", () => {
    const p = palette({ meow_body: "ansi:magentaBright" });
    expect(p.body).toEqual([255, 85, 255]);
    expect(() => paint(frame("E1"), p)).not.toThrow();
  });
  test("the partner is the body turned 45 degrees round the hue wheel", () => {
    const p = palette({ meow_body: "rgb(255,0,0)" });
    expect(p.partner.map(Math.round)).toEqual([255, 0, 191]);
  });
  test("the shadow sits under the feet", () => {
    const img = paint(frame("E1"), pal()), row = (foot("E1") + 1) * 2;
    const alpha = (x, y) => img.rgba[(y * img.w + x) * 4 + 3];
    expect(alpha(32, row)).toBe(77);
    expect(alpha(32, row + 2)).toBe(77);
    expect(alpha(0, row)).toBe(0);
    expect(alpha(32, row + 4)).toBe(0);
    // the shadow lies under the feet, never over the cat
    const under = [];
    for (let y = row; y < img.h; y++) for (let x = 0; x < img.w; x++) under.push(alpha(x, y));
    expect(under.every((a) => a === 0 || a === 77)).toBe(true);
  });
  test("the shadow narrows in the air", () => {
    const row = (foot("E1") + 1) * 2;
    const wide = paint(frame("E1"), pal()), air = paint(frame("E1"), pal(), { air: true });
    const alpha = (img, x) => img.rgba[(row * img.w + x) * 4 + 3];
    expect([alpha(wide, 20), alpha(air, 20)]).toEqual([77, 0]);
  });
  test("the bell glints only when it jingles", () => {
    const quiet = paint(frame("E1"), pal()), ring = paint(frame("E1"), pal(), { jingle: true });
    let differing = 0;
    for (let i = 0; i < quiet.rgba.length; i++) if (quiet.rgba[i] !== ring.rgba[i]) differing++;
    // one sprite pixel (2x2) in rgb
    expect(differing).toBeGreaterThan(0);
    expect(differing).toBeLessThanOrEqual(12);
  });
});

suite("place", () => {
  test("stands every frame on the same line", () => {
    for (const n of ["E1", "E2", "idle"]) {
      const at = place(n, 101, 500, 0);
      expect(at.y + (foot(n) + 1) * 2).toBe(500);
      // x snaps to whole sprite pixels: 101 / 2 rounds to 51
      expect(at.x).toBe(102);
      expect(place(n, 100.6, 500, 0).x).toBe(100);
    }
  });
  test("rise lifts the cat", () => {
    expect(place("E1", 100, 500, 2).y).toBe(place("E1", 100, 500, 0).y - 2);
  });
});

suite("poseFrame", () => {
  const f = (pose, o = {}) => poseFrame(pose, { facing: "right", t: 1, energy: 1, ...o });
  test("maps the poses", () => {
    expect(f("stretch").name).toBe("tired");
    // petted over and over it sits with its eyes shut, not on the frame it turns round on
    expect(f("roll").name).toBe("idle");
    expect(f("roll").edits.blink).toBe(true);
    expect(f("startled").name).toBe("alert");
    // looking up it sits with its eyes raised, not on a frame of running away
    expect(f("look-up").name).toBe("idle");
    expect(f("look-up").edits.up).toBe(true);
    expect(f("loaf").name).toBe("loaf");
    expect(f("crouch").name).toBe("E2");
    expect(f("crouch", { facing: "left" }).name).toBe("W2");
    expect(f("type").name).toBe("idle");
    expect(f("stand").name).toBe("idle");
  });
  test("standing it looks the way it faces", () => {
    expect(f("stand").edits.look).toBe(1);
    expect(f("stand", { facing: "left" }).edits.look).toBe(-1);
    expect(f("sit").edits.look).toBeUndefined();
  });
  test("spinning, every frame stands on the same row of the sheet: the back view's tail hangs under the line, the cat doesn't bob", () => {
    const turn = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7].map((t) => f("spin", { t: t + 0.01 }));
    // the row of the sheet on the foot line is the side view's feet, for all eight
    for (const fr of turn) expect(foot(fr.name) + fr.rise / SCALE).toBe(foot("E2"));
    expect(turn.find((fr) => fr.name === "N2").rise).toBe(-3 * SCALE);
    expect(turn.find((fr) => fr.name === "E2").rise).toBe(0);
    // and placed, the top of each frame's cell is at one height
    expect(new Set(turn.map((fr) => place(fr.name, 100, 500, fr.rise).y)).size).toBe(1);
    // other poses stand on their own lowest row
    expect(f("sit").rise).toBe(0);
    expect(f("groom").rise).toBe(0);
  });
  test("chasing its tail it spins through the gather frames, clockwise from east", () => {
    expect([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8].map((t) => f("spin", { t: t + 0.01 }).name)).toEqual(["E2", "SE2", "S2", "SW2", "W2", "NW2", "N2", "NE2", "E2"]);
  });
  test("sleep alternates every 0.6 s and grooming cycles every 0.25 s", () => {
    expect(f("sleep", { t: 0 }).name).toBe("sleep1");
    expect(f("sleep", { t: 0.7 }).name).toBe("sleep2");
    expect([0, 0.3, 0.55].map((t) => f("groom", { t }).name)).toEqual(["groom1", "groom2", "groom3"]);
  });
  test("idle life comes from the clock", () => {
    expect(f("sit", { t: 4.2 * 3 + 0.05 }).edits.blink).toBe(true);
    expect(f("sit", { t: 1 }).edits.blink).toBeFalsy();
    expect([0, 0.6, 1.1, 1.6].map((t) => f("stand", { t }).edits.tail)).toEqual([0, 1, 2, 0]);
    expect(f("sit", { t: 7.3 * 2 + 0.05 }).edits.ear).toBe(true);
    expect([0, 0.3].map((t) => f("type", { t }).edits.knead)).toEqual([1, 2]);
    expect(f("sit", { energy: 0.2 }).edits.droop).toBe(true);
    expect(f("sit", { energy: 0.9 }).edits.droop).toBeFalsy();
  });
  test("every frame it names exists", () => {
    for (const pose of ["stand", "sit", "loaf", "sleep", "stretch", "crouch", "groom", "type", "roll", "look-up", "startled", "spin", "walk1", "mystery"])
      for (const facing of ["left", "right"]) for (const t of [0, 0.3, 0.7]) expect(FRAMES).toContain(f(pose, { facing, t }).name);
  });
});

suite("hitMask", () => {
  test("is false on clear pixels and true on the body", () => {
    const hit = hitMask(frame("idle"));
    expect(hit(0, 0)).toBe(false);
    expect(hit(16, 20)).toBe(true);
    expect(hit(-1, 5)).toBe(false);
    expect(hit(32, 5)).toBe(false);
  });
});

suite("effect sprites", () => {
  test("every glyph names a sprite", () => {
    expect(Object.values(GLYPH).every((name) => PIX[name])).toBe(true);
    expect(GLYPH["♪"]).toBe("note");
  });
  test("paintPix draws the shape in whole sprite pixels", () => {
    const heart = paintPix("heart", [255, 0, 0]);
    expect([heart.w, heart.h]).toEqual([14, 12]);
    const a = (x, y) => heart.rgba[(y * heart.w + x) * 4 + 3];
    expect([a(0, 0), a(2, 0), a(6, 10)]).toEqual([0, 255, 255]);
    expect([...heart.rgba.slice(8, 11)]).toEqual([255, 0, 0]);
  });
  test("a yarn ball uses the second colour for its strands", () => {
    const yarn = paintPix("yarn", [10, 20, 30], [200, 100, 50]);
    const colours = new Set();
    for (let i = 0; i < yarn.rgba.length; i += 4) if (yarn.rgba[i + 3]) colours.add(yarn.rgba.slice(i, i + 3).join());
    expect([...colours].sort()).toEqual(["10,20,30", "200,100,50"]);
  });
  test("dust is one pixel at the scale", () => {
    expect(paintPix("dust", [1, 2, 3], undefined, 3)).toMatchObject({ w: 3, h: 3 });
  });
});
