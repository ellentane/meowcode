// Pure-JS replacement for the native `Bun.ant.CellSegmenter` that the TUI
// renderer (src/ink, vendor/ink/screen-renderer.js) expects from a patched runtime.
//
// The contract (method names, bit layouts, return encodings, buffer ownership)
// is documented in HANDOFF.md and was recovered from the caller, `class Xd` in
// vendor/ink/screen-renderer.js. Everything else here — parsing, interning, width lookup —
// is an implementation choice.
//
// Width semantics deliberately mirror the rest of the stack: the layout and the
// ANSI writer both measure with `Bun.stringWidth(s, {ambiguousIsNarrow})`, and
// the writer advances a `wide` cell by that same measurement of its grapheme,
// so every advance here is `Bun.stringWidth` of a single grapheme cluster.

const ESC = 0x1b;
const TAB_FLAG = 0x100;
const RUN_SHIFT = 10;

// Return-value encoding shared by paint()/setCell(): endColumn in bits 0..19,
// damageMinX in bits 20..35, damageMaxX in bits 36+. Decoded by the caller with
// float arithmetic, so it is built with multiplication, never with `|`.
const COL_BASE = 1048576; // 2^20
const MAX_BASE = 68719476736; // 2^36

// SGR attribute categories. Each occupies one slot in the active-style list so
// a new value of the same category replaces the old one in place.
const CAT_BOLD = 0,
  CAT_DIM = 1,
  CAT_ITALIC = 2,
  CAT_UNDERLINE = 3,
  CAT_BLINK = 4,
  CAT_INVERSE = 5,
  CAT_HIDDEN = 6,
  CAT_STRIKE = 7,
  CAT_OVERLINE = 8,
  CAT_FG = 9,
  CAT_BG = 10,
  CAT_ULCOLOR = 11;
const CLOSE_SEQ = [22, 22, 23, 24, 25, 27, 28, 29, 55, 39, 49, 59].map(
  (n) => `\x1b[${n}m`,
);
// Which categories a closing code removes.
const CLOSES = new Map([
  [22, [CAT_BOLD, CAT_DIM]],
  [23, [CAT_ITALIC]],
  [24, [CAT_UNDERLINE]],
  [25, [CAT_BLINK]],
  [27, [CAT_INVERSE]],
  [28, [CAT_HIDDEN]],
  [29, [CAT_STRIKE]],
  [39, [CAT_FG]],
  [49, [CAT_BG]],
  [55, [CAT_OVERLINE]],
  [59, [CAT_ULCOLOR]],
]);

function simpleCategory(code) {
  switch (code) {
    case 1:
      return CAT_BOLD;
    case 2:
      return CAT_DIM;
    case 3:
      return CAT_ITALIC;
    case 4:
    case 21:
      return CAT_UNDERLINE;
    case 5:
    case 6:
      return CAT_BLINK;
    case 7:
      return CAT_INVERSE;
    case 8:
      return CAT_HIDDEN;
    case 9:
      return CAT_STRIKE;
    case 53:
      return CAT_OVERLINE;
  }
  if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) return CAT_FG;
  if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) return CAT_BG;
  return -1;
}

function isControl(ch) {
  return ch < 0x20 || ch === 0x7f || (ch >= 0x80 && ch < 0xa0);
}

function grow(arr, needed) {
  if (arr.length >= needed) return arr;
  const next = new Int32Array(Math.max(needed, 2 * arr.length));
  next.set(arr);
  return next;
}

export class CellSegmenter {
  // Exposed, append-only, mutated in place (the caller caches indices).
  graphemes = [];
  sgrKeys = [""];
  sgrCloseKeys = [""];
  uris = [""];

  constructor(opts) {
    this._widthOpts = { ambiguousIsNarrow: opts.ambiguousIsNarrow !== false };

    const ranges = opts.substitute ?? [];
    if (ranges.length > 0) {
      const cls = ranges
        .map(([a, b]) =>
          a === b
            ? `\\u{${a.toString(16)}}`
            : `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}`,
        )
        .join("");
      this._substTest = new RegExp(`[${cls}]`, "u");
      this._substAll = new RegExp(`[${cls}]`, "gu");
      this._substMin = Math.min(...ranges.map(([a]) => a));
    } else {
      this._substTest = null;
      this._substAll = null;
      this._substMin = Infinity;
    }

    // The screen's cell layout, for paint() and setCell(). A segmenter made only to measure text
    // (upstream's width cache and line truncation, from 2.1.330) has none: segment() and graphemes
    // need nothing from it, and painting without one says so.
    this._screen = opts.screen != null;
    const s = opts.screen ?? {};
    this._widthMask = s.widthMask;
    this._narrow = s.narrow;
    this._wide = s.wide;
    this._spacerTail = s.spacerTail;
    this._spacerHead = s.spacerHead;
    this._emptyChar = s.emptyCharIndex;
    this._spacerChar = s.spacerCharIndex;
    this._emptyWord = s.emptyWord | 0;
    this._tabWidth = s.tabWidth > 0 ? s.tabWidth : 8;

    this._segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

    // Grapheme interning: ASCII fast table plus a map for everything else.
    // `_advances` is parallel to `graphemes`.
    this._ascii = new Int32Array(128).fill(-1);
    this._graphemeIds = new Map();
    this._advances = new Int32Array(256);
    this._tabIdx = this._internGrapheme("\t");

    // Style states. State i is described by parallel arrays of categories and
    // opening sequences; sgrKeys[i]/sgrCloseKeys[i] are their NUL-joined forms.
    this._stateCats = [[]];
    this._stateOpens = [[]];
    this._sgrIds = new Map([["", 0]]);
    // (stateIdx, raw SGR params) -> resulting stateIdx. Styled text is re-fed
    // every frame, so after the first frame no SGR is ever parsed again.
    this._transitions = new Map();

    this._uriIds = new Map([["", 0]]);

    // Scratch output, copied into the caller's arrays only when they fit.
    this._cells = new Int32Array(1024);
    this._runs = new Int32Array(64);

    // Per-call parse state.
    this._sgr = 0;
    this._uri = 0;

    // Damage span of the paint()/setCell() in progress: [lo, hi).
    this._lo = 0;
    this._hi = 0;
  }

  // ---------------------------------------------------------------- segment

  segment(text, cells, runs, _reordered) {
    // `reordered` only changes how the caller scans for the max run index.
    // Cells are always emitted in visual order with non-decreasing run indices
    // here, so both scans agree and the flag needs no handling.
    const n = text.length;
    let out = this._cells;
    let outRuns = this._runs;
    let c = 0; // cells written
    let r = 0; // current run index
    let runStart = 0; // first cell of the current run
    let lastWasCell = false; // last emission was a grapheme (not tab/control)
    this._sgr = 0;
    this._uri = 0;
    outRuns[0] = 0;
    outRuns[1] = 0;

    let i = 0;
    while (i < n) {
      const ch = text.charCodeAt(i);

      if (ch === ESC) {
        i = this._escape(text, i, n);
        if (this._sgr !== outRuns[2 * r] || this._uri !== outRuns[2 * r + 1]) {
          if (c > runStart) {
            r++;
            runStart = c;
            if (2 * r + 2 > outRuns.length) outRuns = this._runs = grow(outRuns, 2 * r + 2);
          }
          outRuns[2 * r] = this._sgr;
          outRuns[2 * r + 1] = this._uri;
        }
        continue;
      }

      if (isControl(ch)) {
        if (ch === 0x09) {
          if (2 * c + 2 > out.length) out = this._cells = grow(out, 2 * c + 2);
          out[2 * c] = this._tabIdx;
          out[2 * c + 1] = (r << RUN_SHIFT) | TAB_FLAG;
          c++;
        }
        lastWasCell = false;
        i++;
        continue;
      }

      // A printable chunk runs to the next control/escape. Pure-ASCII chunks
      // are one grapheme per code unit (CR LF is the only ASCII cluster and is
      // excluded as control); anything else goes through Intl.Segmenter.
      let j = i + 1;
      let ascii = ch < 0x80;
      while (j < n) {
        const d = text.charCodeAt(j);
        if (isControl(d)) break;
        if (d >= 0x80) ascii = false;
        j++;
      }

      if (ascii) {
        if (2 * (c + (j - i)) > out.length) out = this._cells = grow(out, 2 * (c + (j - i)));
        const word = (r << RUN_SHIFT) | 1;
        for (let k = i; k < j; k++) {
          const code = text.charCodeAt(k);
          let idx = this._ascii[code];
          if (idx === -1) idx = this._internGrapheme(text[k]);
          out[2 * c] = idx;
          out[2 * c + 1] = word;
          c++;
        }
        lastWasCell = true;
      } else {
        c = this._emitClusters(text.slice(i, j), c, r, lastWasCell);
        out = this._cells;
        lastWasCell = true;
      }
      i = j;
    }

    if (c === 0) return 0;
    const runCount = r + 1;
    if (cells.length < 2 * c || runs.length < 2 * runCount) {
      // Caller reallocates both arrays to 2 * max(-ret, oldLength) int32s,
      // so -max(cells, runs) is enough for the retry.
      return -Math.max(c, runCount);
    }
    cells.set(out.subarray(0, 2 * c));
    runs.set(outRuns.subarray(0, 2 * runCount));
    return c;
  }

  // Emits one cell per grapheme cluster of `chunk` (printable, non-ASCII text).
  // When `joinPrev` is set the chunk directly follows an escape sequence and
  // the previous cell's cluster may continue into it (e.g. an SGR between an
  // emoji and its VS16/ZWJ); the layout measures the escape-stripped string,
  // so such a split cluster is rejoined into the previous cell.
  _emitClusters(chunk, c, r, joinPrev) {
    let out = this._cells;
    let prev = null;
    if (joinPrev && c > 0) {
      prev = this.graphemes[out[2 * (c - 1)]];
      chunk = prev + chunk;
    }
    let first = prev !== null;
    for (const { segment: g } of this._segmenter.segment(chunk)) {
      if (first) {
        first = false;
        if (g.length < prev.length) {
          // Prepending changed the previous cluster's own boundary (not
          // expected from UAX #29, but never corrupt the output over it).
          return this._emitClusters(chunk.slice(prev.length), c, r, false);
        }
        if (g.length > prev.length) {
          const idx = this._graphemeIds.get(g) ?? this._internGrapheme(g);
          out[2 * (c - 1)] = idx;
          out[2 * (c - 1) + 1] = (out[2 * (c - 1) + 1] & ~0xff) | this._advances[idx];
        }
        continue;
      }
      const code = g.charCodeAt(0);
      let idx = g.length === 1 && code < 0x80 ? this._ascii[code] : this._graphemeIds.get(g);
      if (idx === undefined || idx === -1) idx = this._internGrapheme(g);
      const adv = this._advances[idx];
      // Standalone zero-width clusters (ZWSP, lone marks, soft hyphen…)
      // contribute nothing to layout width and nothing to the grid.
      if (adv === 0) continue;
      if (2 * c + 2 > out.length) out = this._cells = grow(out, 2 * c + 2);
      out[2 * c] = idx;
      out[2 * c + 1] = (r << RUN_SHIFT) | adv;
      c++;
    }
    return c;
  }

  _internGrapheme(g) {
    let s = g;
    if (this._substTest !== null && this._substTest.test(s)) {
      // Same substitution the JS side applies before measuring (Tc()).
      s = s.replace(this._substAll, "�");
      const existing = this._graphemeIds.get(s);
      if (existing !== undefined) {
        this._graphemeIds.set(g, existing);
        return existing;
      }
    }
    const idx = this.graphemes.length;
    this.graphemes.push(s);
    if (idx >= this._advances.length) this._advances = grow(this._advances, idx + 1);
    let adv = 0;
    if (s.length === 1) {
      const code = s.charCodeAt(0);
      if (code >= 0x20 && code < 0x7f) {
        adv = 1;
        this._ascii[code] = idx;
      } else if (code < 0x80) {
        this._ascii[code] = idx;
      } else {
        adv = Bun.stringWidth(s, this._widthOpts);
      }
    } else {
      adv = Bun.stringWidth(s, this._widthOpts);
    }
    this._advances[idx] = adv < 0 ? 0 : adv > 255 ? 255 : adv;
    this._graphemeIds.set(s, idx);
    if (s !== g) this._graphemeIds.set(g, idx);
    return idx;
  }

  // Consumes one escape sequence starting at text[i] === ESC and returns the
  // index just past it. Updates this._sgr / this._uri for SGR and OSC 8.
  _escape(text, i, n) {
    if (i + 1 >= n) return n;
    const kind = text.charCodeAt(i + 1);

    if (kind === 0x5b /* [ */) {
      let j = i + 2;
      while (j < n) {
        const d = text.charCodeAt(j);
        if (d >= 0x40 && d <= 0x7e) break;
        j++;
      }
      if (j >= n) return n;
      if (text.charCodeAt(j) === 0x6d /* m */) {
        this._sgr = this._applySgr(this._sgr, text.slice(i + 2, j));
      }
      return j + 1;
    }

    if (kind === 0x5d /* ] */) {
      // OSC: terminated by BEL or ST (ESC \).
      let j = i + 2;
      let end = n;
      let next = n;
      while (j < n) {
        const d = text.charCodeAt(j);
        if (d === 0x07) {
          end = j;
          next = j + 1;
          break;
        }
        if (d === ESC && j + 1 < n && text.charCodeAt(j + 1) === 0x5c) {
          end = j;
          next = j + 2;
          break;
        }
        j++;
      }
      if (text.charCodeAt(i + 2) === 0x38 /* 8 */ && text.charCodeAt(i + 3) === 0x3b /* ; */) {
        const sep = text.indexOf(";", i + 4);
        const uri = sep !== -1 && sep < end ? text.slice(sep + 1, end) : "";
        this._uri = this._internUri(uri);
      }
      return next;
    }

    if (kind === 0x50 || kind === 0x5f || kind === 0x5e || kind === 0x58) {
      // DCS / APC / PM / SOS: skip to ST.
      const st = text.indexOf("\x1b\\", i + 2);
      return st === -1 ? n : st + 2;
    }

    if (kind >= 0x20 && kind <= 0x2f) {
      // nF escape (e.g. ESC ( B): intermediates then one final byte.
      let j = i + 2;
      while (j < n && text.charCodeAt(j) >= 0x20 && text.charCodeAt(j) <= 0x2f) j++;
      return Math.min(n, j + 1);
    }

    return i + 2;
  }

  _internUri(uri) {
    let idx = this._uriIds.get(uri);
    if (idx === undefined) {
      idx = this.uris.length;
      this.uris.push(uri);
      this._uriIds.set(uri, idx);
    }
    return idx;
  }

  _applySgr(state, params) {
    const key = state + "\0" + params;
    const cached = this._transitions.get(key);
    if (cached !== undefined) return cached;

    let cats = this._stateCats[state].slice();
    let opens = this._stateOpens[state].slice();

    const parts = params.length === 0 ? [""] : params.split(";");
    for (let p = 0; p < parts.length; p++) {
      let part = parts[p];
      let sub = null;
      const colon = part.indexOf(":");
      if (colon !== -1) {
        sub = part.slice(colon + 1).split(":");
        part = part.slice(0, colon);
      }
      const code = part === "" ? 0 : parseInt(part, 10);
      if (Number.isNaN(code)) continue;

      if (code === 0) {
        cats = [];
        opens = [];
        continue;
      }

      const closes = CLOSES.get(code);
      if (closes !== undefined) {
        for (let k = cats.length - 1; k >= 0; k--) {
          if (closes.includes(cats[k])) {
            cats.splice(k, 1);
            opens.splice(k, 1);
          }
        }
        continue;
      }

      if (code === 38 || code === 48 || code === 58) {
        // Extended colour: `38;5;n`, `38;2;r;g;b`, or the colon forms
        // `38:5:n`, `38:2:r:g:b`, `38:2::r:g:b`. Normalised to the
        // semicolon form the caller's SGR regex accepts.
        let args;
        if (sub !== null) {
          args = sub;
          // `38:2::r:g:b` carries an empty colour-space id; drop it.
          if (args[0] === "2" && args.length >= 5) args = [args[0], ...args.slice(args.length - 3)];
        } else {
          const mode = parts[p + 1];
          if (mode === "5") {
            args = parts.slice(p + 1, p + 3);
            p += 2;
          } else if (mode === "2") {
            args = parts.slice(p + 1, p + 5);
            p += 4;
          } else {
            continue;
          }
        }
        if (args[0] === "5" && args.length >= 2) args = args.slice(0, 2);
        else if (args[0] === "2" && args.length >= 4) args = args.slice(0, 4);
        else continue;
        if (args.some((a) => a === "" || Number.isNaN(parseInt(a, 10)))) continue;
        const cat = code === 38 ? CAT_FG : code === 48 ? CAT_BG : CAT_ULCOLOR;
        this._setStyle(cats, opens, cat, `\x1b[${code};${args.join(";")}m`);
        continue;
      }

      const cat = simpleCategory(code);
      if (cat === -1) continue;
      if (code === 4 && sub !== null && sub[0] === "0") {
        // `4:0` turns underline off.
        const k = cats.indexOf(CAT_UNDERLINE);
        if (k !== -1) cats.splice(k, 1), opens.splice(k, 1);
        continue;
      }
      // Underline styles (`4:3`) degrade to plain underline: the caller only
      // accepts single-parameter sequences.
      this._setStyle(cats, opens, cat, `\x1b[${code}m`);
    }

    const result = this._internState(cats, opens);
    this._transitions.set(key, result);
    return result;
  }

  _setStyle(cats, opens, cat, open) {
    const k = cats.indexOf(cat);
    if (k === -1) {
      cats.push(cat);
      opens.push(open);
    } else {
      opens[k] = open;
    }
  }

  _internState(cats, opens) {
    const key = opens.join("\0");
    let idx = this._sgrIds.get(key);
    if (idx === undefined) {
      idx = this.sgrKeys.length;
      this.sgrKeys.push(key);
      this.sgrCloseKeys.push(cats.map((c) => CLOSE_SEQ[c]).join("\0"));
      this._stateCats.push(cats);
      this._stateOpens.push(opens);
      this._sgrIds.set(key, idx);
    }
    return idx;
  }

  // ------------------------------------------------------------------ paint

  paint(dest, destWidth, col, row, src, count, _reserved, charIndices, runWords) {
    if (!this._screen) throw new Error("CellSegmenter: paint needs the screen layout it was made without");
    const base = row * destWidth;
    const tabW = this._tabWidth;
    const wideK = this._wide;
    const tailK = this._spacerTail;
    const headK = this._spacerHead;
    this._lo = destWidth;
    this._hi = 0;

    let x = col;
    for (let i = 0; i < count && x < destWidth; i++) {
      const w = src[2 * i + 1];
      const word = runWords[w >>> RUN_SHIFT];
      let adv;
      if ((w & TAB_FLAG) !== 0) {
        adv = tabW - (((x % tabW) + tabW) % tabW);
        const end = Math.min(x + adv, destWidth);
        for (let k = Math.max(x, 0); k < end; k++) this._put(dest, base, k, destWidth, this._emptyChar, word);
      } else {
        adv = w & 0xff;
        if (adv === 1) {
          if (x >= 0) this._put(dest, base, x, destWidth, charIndices[src[2 * i]], word);
        } else if (adv >= 2) {
          if (x < 0) {
            // Partly off the left edge: blank the visible part.
            for (let k = 0; k < x + adv && k < destWidth; k++) this._put(dest, base, k, destWidth, this._emptyChar, this._emptyWord);
          } else if (x + adv > destWidth) {
            // Would straddle the right edge: filler instead of the glyph.
            for (let k = x; k < destWidth; k++) this._put(dest, base, k, destWidth, this._spacerChar, word | headK);
          } else {
            this._put(dest, base, x, destWidth, charIndices[src[2 * i]], word | wideK);
            for (let k = 1; k < adv; k++) this._put(dest, base, x + k, destWidth, this._spacerChar, word | tailK);
          }
        }
      }
      x += adv;
    }

    return this._result(Math.min(x, destWidth));
  }

  setCell(dest, destWidth, col, row, charIndex, styleWord) {
    if (!this._screen) throw new Error("CellSegmenter: setCell needs the screen layout it was made without");
    this._lo = destWidth;
    this._hi = 0;
    if (col < 0 || col >= destWidth || row < 0) return this._result(Math.max(0, Math.min(col, destWidth)));
    const base = row * destWidth;
    const mask = this._widthMask;
    let end = col + 1;
    if ((styleWord & mask) === this._wide) {
      const plain = styleWord & ~mask;
      if (col + 1 < destWidth) {
        this._put(dest, base, col, destWidth, charIndex, styleWord);
        this._put(dest, base, col + 1, destWidth, this._spacerChar, plain | this._spacerTail);
        end = col + 2;
      } else {
        this._put(dest, base, col, destWidth, this._spacerChar, plain | this._spacerHead);
      }
    } else {
      this._put(dest, base, col, destWidth, charIndex, styleWord);
    }
    return this._result(end);
  }

  // Writes one cell, keeping wide pairs consistent: overwriting either half
  // of a pair blanks the other half, matching the repair the JS blit does.
  _put(dest, base, x, destWidth, charIndex, word) {
    const mask = this._widthMask;
    const idx = (base + x) << 1;
    const oldKind = dest[idx + 1] & mask;
    if (oldKind === this._spacerTail) {
      if ((word & mask) !== this._spacerTail && x > 0 && (dest[idx - 1] & mask) === this._wide) {
        dest[idx - 2] = this._emptyChar;
        dest[idx - 1] = this._emptyWord;
        if (x - 1 < this._lo) this._lo = x - 1;
      }
    } else if (oldKind === this._wide && x + 1 < destWidth) {
      if ((dest[idx + 3] & mask) === this._spacerTail) {
        dest[idx + 2] = this._emptyChar;
        dest[idx + 3] = this._emptyWord;
        if (x + 2 > this._hi) this._hi = x + 2;
      }
    }
    dest[idx] = charIndex;
    dest[idx + 1] = word;
    if (x < this._lo) this._lo = x;
    if (x + 1 > this._hi) this._hi = x + 1;
  }

  _result(endColumn) {
    const lo = this._lo;
    const hi = this._hi;
    // lo >= hi means "nothing touched"; the caller skips the damage merge.
    if (lo >= hi) return endColumn;
    return endColumn + lo * COL_BASE + hi * MAX_BASE;
  }
}

// Installs the class where the renderer looks for it. A real native
// implementation, if one is ever present, is left alone.
export function installCellSegmenter() {
  const ant = Bun.ant ?? (Bun.ant = {});
  if (typeof ant.CellSegmenter !== "function") ant.CellSegmenter = CellSegmenter;
  return ant.CellSegmenter;
}

installCellSegmenter();
