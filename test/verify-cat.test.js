// verify's cat check (tools/fork/stages/verify.js catOnScreen): the first screen shows the living
// cat, in its gradient, wherever it stands, and the banner's mascot doesn't count for it.
import { describe, expect, test } from "bun:test";
import { catOnScreen } from "../tools/fork/stages/verify.js";

const W = 40;
const blank = () => Array.from({ length: W }, () => [" ", "default", "default"]);
const line = (text, fg = "default", bg = "default") => {
  const r = blank();
  [...text].forEach((ch, i) => (r[i] = [ch, fg, bg]));
  return r;
};
const FACE = [" ▗▄▖ ▗▄▖ ", "▐ ‿ ω ‿ ▌", "▝▀▀▀▀▀▀▀▜"];
// the cat's rows drawn into `rows` from (x, y)
function drawCat(rows, x, y, catRows, color) {
  catRows.forEach((t, dy) => {
    [...t].forEach((ch, i) => (rows[y + dy][x + i] = ch === " " ? [" ", "default", "default"] : [ch, /[‿ω]/.test(ch) ? "000000" : color, /[‿ω]/.test(ch) ? color : "default"]));
  });
}
// a screen: banner, the cat at column 10, a gap, the prompt box
function screen({ catRows = FACE, color = "c070e0", gap = 1 } = {}) {
  const rows = [line("Meowcode v2.1.312"), blank(), blank()];
  catRows.forEach(() => rows.push(blank()));
  drawCat(rows, 10, 3, catRows, color);
  for (let i = 0; i < gap; i++) rows.push(blank());
  rows.push(line("─".repeat(W), "8a7098"), line("❯"), line("─".repeat(W), "8a7098"));
  return rows;
}

describe("catOnScreen", () => {
  test("a sleeping pink cat right above the prompt box passes", () => {
    expect(catOnScreen(screen())[0]).toBe(true);
  });
  test("no cat fails", () => {
    expect(catOnScreen(screen({ catRows: [] }))[0]).toBe(false);
  });
  test("an orange cat fails", () => {
    const [ok, detail] = catOnScreen(screen({ color: "e07040" }));
    expect(ok).toBe(false);
    expect(detail).toMatch(/off-palette/);
  });
  test("a cat far above the prompt box, on a ledge, passes", () => {
    expect(catOnScreen(screen({ gap: 8 }))[0]).toBe(true);
  });
  test("a cat standing on the prompt box's top rule passes", () => {
    expect(catOnScreen(screen({ gap: 0 }))[0]).toBe(true);
  });
  test("coloured text beside the cat's box is not the cat", () => {
    const s = screen();
    [..."orange words"].forEach((ch, i) => (s[4][26 + i] = [ch, "e07040", "default"]));
    expect(catOnScreen(s)[0]).toBe(true);
  });
  test("an ω in the text is not the cat's face", () => {
    const s = screen({ catRows: [] });
    [..."ω"].forEach((ch, i) => (s[4][12 + i] = [ch, "e07040", "default"]));
    const [ok, detail] = catOnScreen(s);
    expect(ok).toBe(false);
    expect(detail).toMatch(/face/);
  });
  test("an ω in the text above the cat doesn't hide it", () => {
    const s = screen({ gap: 3 });
    s[2][30] = ["ω", "default", "default"];
    expect(catOnScreen(s)[0]).toBe(true);
  });
  test("every face the text cat can show is found", () => {
    for (const face of [" ● ω ● ", "  ● ω ●", " ‿ ω ‿ ", " ‿ ω ● ", " ° ω ° ", " O ω O "])
      expect(catOnScreen(screen({ catRows: [" ▗▄▖ ▗▄▖ ", `▐${face}▌`, "▝▀▀▀▀▀▀▀▜"] }))[0]).toBe(true);
  });
  test("Final review: cells holding more than one UTF-16 unit before the face don't shift the box", () => {
    const s = screen();
    // in front of the cat on its face's row: a wide emoji (its cell, then a spacer) and a letter
    // under a pile of combining marks, as pyte stores them, one cell each
    s[4][0] = ["😺", "default", "default"];
    s[4][1] = ["", "default", "default"];
    s[4][3] = [`e${"\u0301".repeat(16)}`, "default", "default"];
    const [ok, detail] = catOnScreen(s);
    expect(detail).toBe("");
    expect(ok).toBe(true);
  });
  test("the banner's mascot alone is not the living cat", () => {
    const s = screen({ catRows: [] });
    s.unshift(blank(), blank(), blank());
    drawCat(s, 0, 0, FACE, "c070e0");
    const [ok, detail] = catOnScreen(s);
    expect(ok).toBe(false);
    expect(detail).toMatch(/face/);
  });
});
