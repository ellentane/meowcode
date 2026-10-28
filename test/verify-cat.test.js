// verify's cat check (tools/fork/stages/verify.js catOnScreen): the first screen shows the living
// cat, in its gradient, in the rows right above the prompt box.
import { describe, expect, test } from "bun:test";
import { catOnScreen } from "../tools/fork/stages/verify.js";

const W = 40;
const blank = () => Array.from({ length: W }, () => [" ", "default", "default"]);
const line = (text, fg = "default", bg = "default") => {
  const r = blank();
  [...text].forEach((ch, i) => (r[i] = [ch, fg, bg]));
  return r;
};
// a screen: banner, the band with the cat at column 10, a gap, the prompt box
function screen({ catRows = [" ▗▄▖ ▗▄▖ ", "▐ ‿ ω ‿ ▌", "▝▀▀▀▀▀▀▀▜"], color = "c070e0", gap = 1 } = {}) {
  const rows = [line("Meowcode v2.1.312"), blank(), blank()];
  for (const t of catRows) {
    const r = blank();
    [...t].forEach((ch, i) => (r[10 + i] = ch === " " ? [" ", "default", "default"] : [ch, /[‿ω]/.test(ch) ? "000000" : color, /[‿ω]/.test(ch) ? color : "default"]));
    rows.push(r);
  }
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
  test("a cat far above the prompt box is not on the floor", () => {
    expect(catOnScreen(screen({ gap: 8 }))[0]).toBe(false);
  });
  test("no prompt box fails with a reason", () => {
    const [ok, detail] = catOnScreen([line("nothing")]);
    expect(ok).toBe(false);
    expect(detail).toMatch(/prompt/);
  });
});
