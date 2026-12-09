import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the one MEOWCODE_SRC names; every case skips without it
const SRC = process.env.MEOWCODE_SRC ? process.env.MEOWCODE_SRC : null;
const present = SRC !== null && fs.existsSync(`${SRC}/cell-segmenter.js`);
const suite = present ? describe : describe.skip;
const { CellSegmenter } = present ? await import(`${SRC}/cell-segmenter.js`) : {};

// Exactly what createCellSegmenter() in src/vendor/ink/screen-renderer.js passes.
const SUBSTITUTE = [
  [0x061c, 0x061c],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
];
const SCREEN = {
  widthMask: 3,
  narrow: 0,
  wide: 1,
  spacerTail: 2,
  spacerHead: 3,
  emptyCharIndex: 0,
  spacerCharIndex: 1,
  emptyWord: 0,
  tabWidth: 8,
};
const WIDTH_OPTS = { ambiguousIsNarrow: true };
// The caller's acceptance regex for individual sgrKeys entries.
const SGR_ENTRY = /^\x1b\[(?:\d{1,3})(?:;5;\d{1,3}|;2;\d{1,3};\d{1,3};\d{1,3})?m$/;

function make() {
  return new CellSegmenter({ ambiguousIsNarrow: true, substitute: SUBSTITUTE, screen: SCREEN });
}

// Mirrors Xd.segment(): negotiate capacity the way the caller does.
function seg(s, text, reordered = false, size = 512) {
  let cells = new Int32Array(size);
  let runs = new Int32Array(size);
  let n = s.segment(text, cells, runs, reordered);
  if (n < 0) {
    const m = Math.max(-n, cells.length);
    cells = new Int32Array(2 * m);
    runs = new Int32Array(2 * m);
    n = s.segment(text, cells, runs, reordered);
  }
  expect(n).toBeGreaterThanOrEqual(0);
  const out = [];
  for (let i = 0; i < n; i++) {
    const w = cells[2 * i + 1];
    out.push({ g: s.graphemes[cells[2 * i]], adv: w & 0xff, tab: (w & 0x100) !== 0, run: w >>> 10 });
  }
  const runCount = n === 0 ? 0 : (cells[2 * n - 1] >>> 10) + 1;
  const runList = [];
  for (let j = 0; j < runCount; j++) runList.push({ sgr: runs[2 * j], uri: runs[2 * j + 1] });
  return { n, cells: out, runs: runList, raw: cells, rawRuns: runs };
}

// Mirrors Xd.width().
function width(s, text, start = 0) {
  const { cells } = seg(s, text);
  let col = start;
  for (const c of cells) col += c.tab ? SCREEN.tabWidth - (col % SCREEN.tabWidth) : c.adv;
  return col - start;
}

function decode(ret) {
  return {
    end: ret % 1048576,
    min: Math.floor(ret / 1048576) % 65536,
    max: Math.floor(ret / 68719476736),
  };
}

function word(styleId, link = 0, kind = 0) {
  return (styleId << 17) | (link << 2) | kind;
}

function grid(w, h = 1) {
  return new Int32Array(w * h * 2);
}

function row(dest, w, r = 0) {
  const out = [];
  for (let x = 0; x < w; x++) {
    const i = 2 * (r * w + x);
    out.push({ ch: dest[i], kind: dest[i + 1] & 3, style: dest[i + 1] >>> 17, link: (dest[i + 1] >>> 2) & 0x7fff });
  }
  return out;
}

// Paint `text` at (col,row) the way the caller does: charIndices maps grapheme
// i -> i + 100 so grid values are distinguishable from the reserved 0/1.
function ci(s, g) {
  const i = s.graphemes.indexOf(g);
  expect(i).toBeGreaterThanOrEqual(0);
  return i + 100;
}

function paintText(s, dest, w, col, r, text, styleBase = 1) {
  const { n, raw } = seg(s, text);
  const charIdx = new Int32Array(s.graphemes.length).map((_, i) => i + 100);
  const words = new Int32Array(64).map((_, i) => word(styleBase + i));
  return decode(s.paint(dest, w, col, r, raw, n, undefined, charIdx, words));
}

suite("segment: text and widths", () => {
  test("plain ASCII is one cell per char, advance 1, run 0", () => {
    const s = make();
    const { cells, runs } = seg(s, "hello");
    expect(cells.map((c) => c.g).join("")).toBe("hello");
    expect(cells.every((c) => c.adv === 1 && !c.tab && c.run === 0)).toBe(true);
    expect(runs).toEqual([{ sgr: 0, uri: 0 }]);
  });

  test("empty text yields zero cells", () => {
    expect(make().segment("", new Int32Array(4), new Int32Array(4), false)).toBe(0);
  });

  test("wide, emoji, hangul advance 2 as a single cell", () => {
    const s = make();
    for (const g of ["漢", "👍🏽", "🇨🇿", "한", "🏳️‍🌈", "❤️", "1️⃣"]) {
      const { cells } = seg(s, g);
      expect(cells.length).toBe(1);
      expect(cells[0].g).toBe(g);
      expect(cells[0].adv).toBe(2);
    }
  });

  test("combining marks attach to the preceding cluster", () => {
    const { cells } = seg(make(), "éx");
    expect(cells.map((c) => c.g)).toEqual(["é", "x"]);
    expect(cells[0].adv).toBe(1);
  });

  test("standalone zero-width clusters produce no cell", () => {
    const { cells } = seg(make(), "a​b́­c");
    expect(cells.map((c) => c.g)).toEqual(["a", "b́", "c"]);
    expect(seg(make(), "​‍️").n).toBe(0);
  });

  test("ambiguous-width chars are narrow", () => {
    const { cells } = seg(make(), "①★…");
    expect(cells.map((c) => c.adv)).toEqual([1, 1, 1]);
  });

  test("control characters are dropped", () => {
    const { cells } = seg(make(), "a\x07b\x00c\x7fd\x1fe\x85f\r\ng");
    expect(cells.map((c) => c.g).join("")).toBe("abcdefg");
  });

  test("tabs are flagged, not expanded", () => {
    const s = make();
    const { cells } = seg(s, "ab\tc");
    expect(cells[2].tab).toBe(true);
    expect(cells[2].adv).toBe(0);
    expect(width(s, "ab\tc")).toBe(9);
    expect(width(s, "\t", 7)).toBe(1);
  });

  test("substitute ranges become U+FFFD", () => {
    const s = make();
    const { cells } = seg(s, "‪a؜⁦b‮");
    expect(cells.map((c) => c.g)).toEqual(["�", "a", "�", "�", "b", "�"]);
    expect(cells.every((c) => c.adv === 1)).toBe(true);
    // Only one grapheme entry for the replacement.
    expect(s.graphemes.filter((g) => g === "�").length).toBe(1);
    expect(s.graphemes.some((g) => /[‪-‮؜⁦-⁩]/u.test(g))).toBe(false);
  });

  test("graphemes are interned once and appended in place", () => {
    const s = make();
    const ref = s.graphemes;
    seg(s, "aa漢漢é");
    seg(s, "漢aé");
    expect(s.graphemes).toBe(ref);
    expect(new Set(s.graphemes).size).toBe(s.graphemes.length);
    expect(s.graphemes.filter((g) => g === "漢").length).toBe(1);
  });

  test("a cluster split by an escape sequence is rejoined", () => {
    const s = make();
    const { cells } = seg(s, "\x1b[31m❤\x1b[0m\ufe0f e\x1b[1m\u0301");
    expect(cells.map((c) => [c.g, c.adv, c.run])).toEqual([
      ["❤\ufe0f", 2, 0],
      [" ", 1, 1],
      ["e\u0301", 1, 1],
    ]);
  });

  // A free-floating ZWJ or VS16 after a non-emoji is excluded: Bun.stringWidth's
  // whole-string heuristics diverge from cluster widths there ("★\u200d👍🏽" is 5
  // to it, 3 per cluster), and the ANSI writer measures per cluster as well.
  test("widths agree with Bun.stringWidth across random strings", () => {
    const s = make();
    const pool = [
      "a", "Z", " ", "-", "漢", "字", "한", "👍🏽", "🇨🇿", "🏳️‍🌈", "❤️", "❤", "é", "́",
      "​", "①", "★", "…", "�", "ก้", "ｱ", "　", "‪", "؜",
      "\x1b[1m", "\x1b[31m", "\x1b[0m", "\x1b[38;5;200m", "\x1b[48;2;1;2;3m", "\x1b]8;;http://x\x07",
      "\x1b]8;;\x1b\\", "\x07", "\x00", "\x7f", "­", "👨‍👩‍👧",
    ];
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const subst = /[‪-‮؜⁦-⁩]/gu;
    for (let t = 0; t < 2000; t++) {
      const len = 1 + Math.floor(rnd() * 12);
      let text = "";
      for (let k = 0; k < len; k++) text += pool[Math.floor(rnd() * pool.length)];
      const expected = Bun.stringWidth(Bun.stripANSI(text).replace(subst, "�"), WIDTH_OPTS);
      expect(width(s, text)).toBe(expected);
    }
  });
});

suite("segment: a measuring segmenter, made without a screen", () => {
  // 2.1.330's width cache and line truncation make one with no screen (createCellSegmenter([]) in
  // ink/ansi/...), and read only segment(), graphemes and each cell's width in its low 8 bits
  test("is made, and segments with the widths a screen segmenter gives", () => {
    const bare = new CellSegmenter({ ambiguousIsNarrow: true, substitute: [] });
    const text = "ab 漢字 👍🏽 é";
    const cells = new Int32Array(64);
    const n = bare.segment(text, cells, new Int32Array(64), false);
    const got = [...Array(n)].map((_, i) => [bare.graphemes[cells[2 * i]], cells[2 * i + 1] & 255]);
    const withScreen = new CellSegmenter({ ambiguousIsNarrow: true, substitute: [], screen: SCREEN });
    const ref = new Int32Array(64);
    const m = withScreen.segment(text, ref, new Int32Array(64), false);
    expect(n).toBe(m);
    expect(got).toEqual([...Array(m)].map((_, i) => [withScreen.graphemes[ref[2 * i]], ref[2 * i + 1] & 255]));
    expect(got.map(([g]) => g).join("")).toBe(text);
  });
  test("refuses to paint, which needs the screen's layout", () => {
    const bare = new CellSegmenter({ ambiguousIsNarrow: true, substitute: [] });
    expect(() => bare.setCell(new Int32Array(8), 4, 0, 0, 1, 0)).toThrow(/screen/);
  });
});

suite("segment: styles and runs", () => {
  test("a style change starts a new run; keys split per parameter", () => {
    const s = make();
    const { cells, runs } = seg(s, "ab\x1b[1;31mcd\x1b[0me");
    expect(cells.map((c) => c.run)).toEqual([0, 0, 1, 1, 2]);
    expect(runs.map((r) => r.sgr)).toEqual([0, 1, 0]);
    expect(s.sgrKeys[1]).toBe("\x1b[1m\0\x1b[31m");
    expect(s.sgrCloseKeys[1]).toBe("\x1b[22m\0\x1b[39m");
    for (const k of s.sgrKeys.slice(1)) for (const e of k.split("\0")) expect(e).toMatch(SGR_ENTRY);
  });

  test("leading SGR reuses run 0 rather than leaving an empty run", () => {
    const s = make();
    const { cells, runs } = seg(s, "\x1b[32m\x1b[1mx");
    expect(cells[0].run).toBe(0);
    expect(runs.length).toBe(1);
    expect(s.sgrKeys[runs[0].sgr]).toBe("\x1b[32m\0\x1b[1m");
  });

  test("same-category attributes replace in place; closes remove", () => {
    const s = make();
    const key = (text) => {
      const { runs } = seg(s, text + "x");
      return s.sgrKeys[runs.at(-1).sgr];
    };
    expect(key("\x1b[31m\x1b[32m")).toBe("\x1b[32m");
    expect(key("\x1b[1m\x1b[31m\x1b[39m")).toBe("\x1b[1m");
    expect(key("\x1b[1m\x1b[2m\x1b[22m")).toBe("");
    expect(key("\x1b[4m\x1b[3m\x1b[24m")).toBe("\x1b[3m");
    expect(key("\x1b[31m\x1b[1m\x1b[91m")).toBe("\x1b[91m\0\x1b[1m");
    expect(key("\x1b[m")).toBe("");
    expect(key("\x1b[31m\x1b[m")).toBe("");
    expect(key("\x1b[41m\x1b[49m")).toBe("");
    expect(key("\x1b[53m")).toBe("\x1b[53m");
    expect(s.sgrCloseKeys[s.sgrKeys.indexOf("\x1b[53m")]).toBe("\x1b[55m");
  });

  test("extended colours keep their full sequence", () => {
    const s = make();
    const { runs } = seg(s, "\x1b[38;5;200;48;2;10;20;30mx");
    expect(s.sgrKeys[runs[0].sgr]).toBe("\x1b[38;5;200m\0\x1b[48;2;10;20;30m");
    expect(s.sgrCloseKeys[runs[0].sgr]).toBe("\x1b[39m\0\x1b[49m");
    const colon = seg(s, "\x1b[38:2::1:2:3m\x1b[58:5:7my");
    expect(s.sgrKeys[colon.runs[0].sgr]).toBe("\x1b[38;2;1;2;3m\0\x1b[58;5;7m");
    // Malformed extended colour: the stray parameters are read as plain codes.
    const bad = seg(s, "\x1b[38;9;1mz");
    expect(s.sgrKeys[bad.runs[0].sgr]).toBe("\x1b[9m\0\x1b[1m");
  });

  test("identical style sets intern to one sgrKeys index", () => {
    const s = make();
    const a = seg(s, "\x1b[1m\x1b[31mx").runs[0].sgr;
    const b = seg(s, "\x1b[1;31mx").runs[0].sgr;
    const c = seg(s, "\x1b[32m\x1b[1m\x1b[31mx").runs[0].sgr;
    expect(a).toBe(b);
    expect(c).not.toBe(a); // different order is a different key, as in the style pool
    expect(new Set(s.sgrKeys).size).toBe(s.sgrKeys.length);
  });

  test("unrelated escapes are skipped without producing cells", () => {
    const { cells } = seg(make(), "a\x1b[2Kb\x1b(Bc\x1bPq\x1b\\d\x1b_Gi=1;OK\x1b\\e\x1b]0;title\x07f\x1b7g");
    expect(cells.map((c) => c.g).join("")).toBe("abcdefg");
  });
});

suite("segment: hyperlinks", () => {
  test("OSC 8 opens a run with a uri index; empty uri closes it", () => {
    const s = make();
    const { cells, runs } = seg(s, "a\x1b]8;;http://x\x07b\x1b]8;;\x07c");
    expect(cells.map((c) => c.run)).toEqual([0, 1, 2]);
    expect(runs.map((r) => r.uri)).toEqual([0, 1, 0]);
    expect(s.uris[1]).toBe("http://x");
    expect(s.uris[0]).toBe("");
  });

  test("ST terminator and params are handled; uris intern", () => {
    const s = make();
    const { runs } = seg(s, "\x1b]8;id=1;http://y\x1b\\b\x1b]8;;\x1b\\");
    expect(s.uris[runs[0].uri]).toBe("http://y");
    seg(s, "\x1b]8;;http://y\x07z");
    expect(s.uris.filter((u) => u === "http://y").length).toBe(1);
  });

  test("style and link changes combine into distinct runs", () => {
    const s = make();
    const { runs } = seg(s, "\x1b[31ma\x1b]8;;u\x07b\x1b[39mc\x1b]8;;\x07d");
    expect(runs).toEqual([
      { sgr: 1, uri: 0 },
      { sgr: 1, uri: 1 },
      { sgr: 0, uri: 1 },
      { sgr: 0, uri: 0 },
    ]);
  });
});

suite("segment: capacity negotiation", () => {
  test("too-small arrays return a negative requirement and write nothing", () => {
    const s = make();
    const cells = new Int32Array(4);
    const runs = new Int32Array(4);
    const ret = s.segment("hello world", cells, runs, false);
    expect(ret).toBeLessThan(0);
    expect(-ret).toBeGreaterThanOrEqual(11);
    expect([...cells]).toEqual([0, 0, 0, 0]);
    expect([...runs]).toEqual([0, 0, 0, 0]);
    // The caller's reallocation then succeeds.
    const m = Math.max(-ret, cells.length);
    expect(s.segment("hello world", new Int32Array(2 * m), new Int32Array(2 * m), false)).toBe(11);
  });

  test("many runs also trigger the short path", () => {
    const s = make();
    let text = "";
    for (let i = 0; i < 20; i++) text += `\x1b[${31 + (i % 7)}mx`;
    const ret = s.segment(text, new Int32Array(64), new Int32Array(8), false);
    expect(ret).toBeLessThan(0);
    expect(-ret).toBeGreaterThanOrEqual(20);
  });

  test("reordered flag does not change output", () => {
    const s = make();
    const a = seg(s, "\x1b[1mab\x1b[0m漢", false);
    const b = seg(s, "\x1b[1mab\x1b[0m漢", true);
    expect(b.cells).toEqual(a.cells);
    expect(b.runs).toEqual(a.runs);
  });

  test("very long input works", () => {
    const s = make();
    const text = "x".repeat(5000) + "漢".repeat(1000);
    expect(width(s, text)).toBe(7000);
  });
});

suite("paint", () => {
  test("ASCII lands cell by cell with run words plus narrow kind", () => {
    const s = make();
    const w = 8;
    const dest = grid(w);
    const ret = paintText(s, dest, w, 1, 0, "ab\x1b[1mc");
    expect(ret).toEqual({ end: 4, min: 1, max: 4 });
    const r = row(dest, w);
    expect(r[0]).toEqual({ ch: 0, kind: 0, style: 0, link: 0 });
    expect(r[1]).toEqual({ ch: ci(s, "a"), kind: 0, style: 1, link: 0 });
    expect(r[2]).toEqual({ ch: ci(s, "b"), kind: 0, style: 1, link: 0 });
    expect(r[3]).toEqual({ ch: ci(s, "c"), kind: 0, style: 2, link: 0 });
    expect(r[4].ch).toBe(0);
  });

  test("row offset is honoured", () => {
    const s = make();
    const w = 5;
    const dest = grid(w, 3);
    paintText(s, dest, w, 0, 2, "xy");
    expect(row(dest, w, 0).every((c) => c.ch === 0)).toBe(true);
    expect(row(dest, w, 2).slice(0, 2).map((c) => c.ch)).toEqual([ci(s, "x"), ci(s, "y")]);
  });

  test("wide glyph writes wide + spacerTail and advances two columns", () => {
    const s = make();
    const w = 6;
    const dest = grid(w);
    const ret = paintText(s, dest, w, 0, 0, "a漢b");
    expect(ret).toEqual({ end: 4, min: 0, max: 4 });
    const r = row(dest, w);
    expect(r[1]).toEqual({ ch: ci(s, "漢"), kind: 1, style: 1, link: 0 });
    expect(r[2]).toEqual({ ch: 1, kind: 2, style: 1, link: 0 });
    expect(r[3]).toEqual({ ch: ci(s, "b"), kind: 0, style: 1, link: 0 });
  });

  test("a wide glyph at the right edge becomes spacerHead and never overflows", () => {
    const s = make();
    const w = 4;
    const dest = grid(w, 2);
    const ret = paintText(s, dest, w, 0, 0, "abc漢d");
    expect(ret.end).toBe(4);
    expect(ret.max).toBe(4);
    const r = row(dest, w);
    expect(r[3]).toEqual({ ch: 1, kind: 3, style: 1, link: 0 });
    // Nothing leaked into the next row.
    expect(row(dest, w, 1).every((c) => c.ch === 0 && c.kind === 0)).toBe(true);
  });

  test("output is clipped at destWidth", () => {
    const s = make();
    const w = 3;
    const dest = grid(w, 2);
    const ret = paintText(s, dest, w, 1, 0, "abcdef");
    expect(ret).toEqual({ end: 3, min: 1, max: 3 });
    expect(row(dest, w).map((c) => c.ch)).toEqual([0, ci(s, "a"), ci(s, "b")]);
    expect(row(dest, w, 1).every((c) => c.ch === 0)).toBe(true);
  });

  test("painting at or beyond destWidth touches nothing and reports clean", () => {
    const s = make();
    const dest = grid(4);
    const ret = paintText(s, dest, 4, 4, 0, "abc");
    expect(ret.min).toBeGreaterThanOrEqual(ret.max);
    expect([...dest].every((v) => v === 0)).toBe(true);
  });

  test("tabs expand to the next stop with the run's style", () => {
    const s = make();
    const w = 12;
    const dest = grid(w);
    const ret = paintText(s, dest, w, 2, 0, "a\tb");
    expect(ret).toEqual({ end: 9, min: 2, max: 9 });
    const r = row(dest, w);
    expect(r[2].ch).toBe(ci(s, "a"));
    for (let x = 3; x < 8; x++) expect(r[x]).toEqual({ ch: 0, kind: 0, style: 1, link: 0 });
    expect(r[8].ch).toBe(ci(s, "b"));
  });

  test("overwriting the head of a wide pair blanks its tail", () => {
    const s = make();
    const w = 6;
    const dest = grid(w);
    paintText(s, dest, w, 1, 0, "漢");
    const ret = paintText(s, dest, w, 1, 0, "a", 5);
    expect(ret).toEqual({ end: 2, min: 1, max: 3 });
    const r = row(dest, w);
    expect(r[1]).toEqual({ ch: ci(s, "a"), kind: 0, style: 5, link: 0 });
    expect(r[2]).toEqual({ ch: 0, kind: 0, style: 0, link: 0 });
  });

  test("overwriting the tail of a wide pair blanks its head", () => {
    const s = make();
    const w = 6;
    const dest = grid(w);
    paintText(s, dest, w, 1, 0, "漢");
    const ret = paintText(s, dest, w, 2, 0, "a", 5);
    expect(ret).toEqual({ end: 3, min: 1, max: 3 });
    const r = row(dest, w);
    expect(r[1]).toEqual({ ch: 0, kind: 0, style: 0, link: 0 });
    expect(r[2]).toEqual({ ch: ci(s, "a"), kind: 0, style: 5, link: 0 });
  });

  test("a wide glyph over a shifted wide pair leaves no orphan", () => {
    const s = make();
    const w = 6;
    const dest = grid(w);
    paintText(s, dest, w, 2, 0, "漢"); // cols 2-3
    paintText(s, dest, w, 1, 0, "字"); // cols 1-2
    const r = row(dest, w);
    expect(r.map((c) => c.kind)).toEqual([0, 1, 2, 0, 0, 0]);
    expect(r[3].ch).toBe(0);
    paintText(s, dest, w, 2, 0, "漢"); // cols 2-3 again, over the tail at 2
    expect(row(dest, w).map((c) => c.kind)).toEqual([0, 0, 1, 2, 0, 0]);
    expect(row(dest, w)[1].ch).toBe(0);
  });

  test("repainting the same wide pair keeps it intact", () => {
    const s = make();
    const w = 4;
    const dest = grid(w);
    paintText(s, dest, w, 0, 0, "漢");
    paintText(s, dest, w, 0, 0, "漢");
    expect(row(dest, w).map((c) => c.kind)).toEqual([1, 2, 0, 0]);
    expect(row(dest, w)[0].ch).toBe(ci(s, "漢"));
  });

  test("hyperlink bits in run words pass through", () => {
    const s = make();
    const w = 4;
    const dest = grid(w);
    const { n, raw } = seg(s, "a\x1b]8;;u\x07b");
    const charIdx = new Int32Array(s.graphemes.length).map((_, i) => i + 100);
    const words = Int32Array.from([word(3, 0), word(3, 7)]);
    s.paint(dest, w, 0, 0, raw, n, undefined, charIdx, words);
    const r = row(dest, w);
    expect(r[0]).toEqual({ ch: ci(s, "a"), kind: 0, style: 3, link: 0 });
    expect(r[1]).toEqual({ ch: ci(s, "b"), kind: 0, style: 3, link: 7 });
  });

  test("high style ids survive the sign bit", () => {
    const s = make();
    const w = 2;
    const dest = grid(w);
    const { n, raw } = seg(s, "漢");
    const charIdx = new Int32Array(s.graphemes.length).map((_, i) => i + 100);
    const words = Int32Array.from([word(0x7fff, 0x7fff)]);
    s.paint(dest, w, 0, 0, raw, n, undefined, charIdx, words);
    const r = row(dest, w);
    expect(r[0]).toEqual({ ch: ci(s, "漢"), kind: 1, style: 0x7fff, link: 0x7fff });
    expect(r[1]).toEqual({ ch: 1, kind: 2, style: 0x7fff, link: 0x7fff });
  });
});

suite("setCell", () => {
  test("narrow write and return encoding", () => {
    const s = make();
    const w = 5;
    const dest = grid(w);
    const ret = decode(s.setCell(dest, w, 3, 0, 42, word(2, 1)));
    expect(ret).toEqual({ end: 4, min: 3, max: 4 });
    expect(row(dest, w)[3]).toEqual({ ch: 42, kind: 0, style: 2, link: 1 });
  });

  test("wide kind writes the pair; at the last column it writes spacerHead", () => {
    const s = make();
    const w = 4;
    const dest = grid(w);
    expect(decode(s.setCell(dest, w, 0, 0, 42, word(1, 0, 1)))).toEqual({ end: 2, min: 0, max: 2 });
    expect(row(dest, w).slice(0, 2)).toEqual([
      { ch: 42, kind: 1, style: 1, link: 0 },
      { ch: 1, kind: 2, style: 1, link: 0 },
    ]);
    expect(decode(s.setCell(dest, w, 3, 0, 42, word(1, 0, 1)))).toEqual({ end: 4, min: 3, max: 4 });
    expect(row(dest, w)[3]).toEqual({ ch: 1, kind: 3, style: 1, link: 0 });
  });

  test("setCell over half a pair repairs the other half", () => {
    const s = make();
    const w = 4;
    const dest = grid(w);
    s.setCell(dest, w, 1, 0, 42, word(1, 0, 1));
    expect(decode(s.setCell(dest, w, 2, 0, 7, word(3)))).toEqual({ end: 3, min: 1, max: 3 });
    expect(row(dest, w).map((c) => c.ch)).toEqual([0, 0, 7, 0]);
    expect(row(dest, w).map((c) => c.kind)).toEqual([0, 0, 0, 0]);
  });

  test("out-of-range column reports clean", () => {
    const s = make();
    const dest = grid(4);
    const ret = decode(s.setCell(dest, 4, 4, 0, 42, 0));
    expect(ret.min).toBeGreaterThanOrEqual(ret.max);
    expect([...dest].every((v) => v === 0)).toBe(true);
  });
});

suite("installation", () => {
  test("importing the module installs the class on Bun.ant", () => {
    expect(typeof Bun.ant?.CellSegmenter).toBe("function");
    const inst = new Bun.ant.CellSegmenter({ ambiguousIsNarrow: true, substitute: SUBSTITUTE, screen: SCREEN });
    expect(Array.isArray(inst.graphemes)).toBe(true);
    expect(inst.sgrKeys.length).toBe(inst.sgrCloseKeys.length);
  });
});
