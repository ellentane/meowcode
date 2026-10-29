// The cat's floor (default renderer): a band of 4 rows between the live status rows and the prompt
// box (patch 69), full width, 3 rows for the cat and 1 of headroom. Below 24 rows or 40 columns,
// in fullscreen, with a screen reader, or while this window doesn't hold the cat, it draws nothing.
// The band is the only thing subscribed to the cat, so a cat frame never re-renders the prompt or
// the footer, and anything that throws in it hides it for the session instead of reaching the
// session. In fullscreen the renderer draws the cat (screen-view.js) with the runtime and the
// looks this view hands it.
//
// It also tells the runtime what it knows: the terminal's size, focus and reduced motion.

import { jsx } from "../vendor/react/jsx-runtime.js";
import { useEffect, useSyncExternalStore, ComponentExport, ReactExports } from "../vendor/react/react.js";
import { Box2 as Box, Text, useIsScreenReaderEnabled, useIsFullscreen } from "../ink/renderer/renderer.js";
import { useResolvedTheme } from "../ui/theme/theme-provider.js";
import { usePrefersReducedMotion } from "../ui/hooks/flags/reduced-motion.js";
import { useTerminalSize } from "../ui/hooks/terminal/use-terminal-size.js";
import { useTerminalFocus, useTerminalFocusState } from "../ui/hooks/terminal/terminal-focus-clock.js";
import { detectMascotStyle, restingPaint, MASCOT_WIDTH, MASCOT_HEIGHT } from "../meow-mascot.js";
import { petSprite } from "./sprites.js";
import { emit } from "./senses.js";
import { useCatRuntime, useCatTraces } from "./runtime.js";
import { setCatLook, setScreenRuntime } from "./screen-view.js";

ReactExports();

export const FLOOR_ROWS = 4;
const MIN_ROWS = 24;
const MIN_COLUMNS = 40;
const PROMPT_X = 8; // where it sits when a session waits for you: over the start of the prompt
const STYLE = detectMascotStyle();

// Effects and props in theme colours.
const EFFECT_COLOR = { "♥": "meow_body", "♪": "suggestion", "!": "warning", "?": "permission", z: "subtle" };
const PROPS = { yarn: { ch: "◉", color: "meow_body" } };

export function floorRows({ rows, columns }) {
  return rows >= MIN_ROWS && columns >= MIN_COLUMNS ? FLOOR_ROWS : 0;
}

export function floorWorld(columns) {
  return { width: columns, height: FLOOR_ROWS, platforms: [{ x0: 0, x1: columns - 1, y: FLOOR_ROWS - 1 }], props: [], prompt: { x: PROMPT_X } };
}

// The band as FLOOR_ROWS rows of `columns` cells { ch, kind, sx?, sy?, color? }, kind being blank,
// body or face (sprite cells; sx, sy their place in the sprite), effect or yarn. Anything outside
// the band is clipped.
export function floorCells(render, columns, style = STYLE) {
  const rows = Array.from({ length: FLOOR_ROWS }, () => Array.from({ length: columns }, () => ({ ch: " ", kind: "blank" })));
  const put = (x, y, cell) => {
    if (y >= 0 && y < FLOOR_ROWS && x >= 0 && x < columns) rows[y][x] = cell;
  };
  const top = render.y - (MASCOT_HEIGHT - 1);
  for (const p of render.props ?? []) {
    const look = PROPS[p.kind];
    if (look) put(p.x, p.y, { ch: look.ch, kind: p.kind, color: look.color });
  }
  const sprite = petSprite(render.pose, render.facing, style);
  for (let sy = 0; sy < MASCOT_HEIGHT; sy++)
    for (let sx = 0; sx < MASCOT_WIDTH; sx++) {
      const c = sprite[sy][sx];
      // blank sprite cells stay see-through, so a prop behind the cat still shows
      if (c.face || c.ch !== " ") put(render.x + sx, top + sy, { ch: c.ch, kind: c.face ? "face" : "body", sx, sy });
    }
  for (const e of render.effects ?? [])
    [...String(e.glyph)].forEach((ch, i) => {
      put(render.x + e.dx + i, top + e.dy, { ch, kind: "effect", color: EFFECT_COLOR[e.glyph] ?? EFFECT_COLOR[ch] ?? "subtle" });
    });
  return rows;
}

const TRACE_MS = 60_000;
const PRINTS = 6;
// display width of one character: 2 for East Asian wide and emoji, else 1
const wide = (ch) => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) || ch.codePointAt(0) >= 0x1f300;

// The floor after the cat left this window (trace: { side, at, title, name }, from the runtime):
// paw prints fading toward the edge it left by and, dim at that edge, where it went. Same rows of
// cells as floorCells.
export function traceCells(trace, columns, now) {
  const rows = Array.from({ length: FLOOR_ROWS }, () => Array.from({ length: columns }, () => ({ ch: " ", kind: "blank" })));
  const age = Math.max(0, now - trace.at);
  const left = Math.max(0, Math.ceil(PRINTS * (1 - age / TRACE_MS)));
  for (let i = 0; i < left && trace.side; i++) {
    const x = trace.side === "right" ? columns - 2 - i * 4 : 1 + i * 4;
    if (x >= 0 && x < columns) rows[FLOOR_ROWS - 1][x] = { ch: "·", kind: "trace", color: "subtle" };
  }
  // the label as cells, a wide character taking its cell and an empty one after it
  const label = [];
  for (const ch of `${trace.name ?? "The cat"} → ${trace.title ?? "another window"}`) {
    const w = wide(ch) ? 2 : 1;
    if (label.length + w > columns - 2) break;
    label.push({ ch, kind: "trace", color: "subtle" });
    if (w === 2) label.push({ ch: "", kind: "trace", color: "subtle" });
  }
  const start = trace.side === "right" ? columns - 1 - label.length : 1;
  label.forEach((cell, i) => {
    rows[FLOOR_ROWS - 2][start + i] = cell;
  });
  return rows;
}

function FloorRow({ cells, paint }) {
  // adjacent cells drawn alike merge into one <Text>
  const spans = [];
  for (const c of cells) {
    const face = c.kind === "face";
    const color = c.kind === "body" || face ? paint(c.sx, c.sy) : c.color ?? null;
    const last = spans.at(-1);
    if (last && last.face === face && (last.color === color || (c.kind === "blank" && !face))) last.text += c.ch;
    else spans.push({ text: c.ch, face, color });
  }
  return jsx(Text, {
    children: spans.map((s, i) =>
      s.face
        ? jsx(Text, { color: "meow_background", backgroundColor: s.color, children: s.text }, i)
        : jsx(Text, { color: s.color ?? undefined, children: s.text }, i),
    ),
  });
}

const noSubscribe = () => () => {};
const nothing = () => null;

function Floor() {
  const hidden = useIsScreenReaderEnabled();
  const fullscreen = useIsFullscreen();
  const { columns, rows } = useTerminalSize();
  const reducedMotion = usePrefersReducedMotion();
  const focused = useTerminalFocus();
  const focusState = useTerminalFocusState(); // "unknown" until the terminal reports focus
  const theme = useResolvedTheme();
  const rt = useCatRuntime(!hidden); // with a screen reader there is no cat at all
  const shown = !hidden && !fullscreen && floorRows({ rows, columns }) > 0;

  useEffect(() => {
    if (focused !== undefined) emit({ type: "focus", focused: focused !== false, known: focusState !== "unknown" });
  }, [focused, focusState]);
  useEffect(() => {
    rt?.setScreen({ columns, rows, renderer: fullscreen ? "fullscreen" : "default", reducedMotion: Boolean(reducedMotion) });
    if (shown) rt?.setWorld(floorWorld(columns));
  }, [rt, columns, rows, fullscreen, reducedMotion, shown]);

  // fullscreen: the renderer draws the cat (screen-view.js); it needs the runtime and the looks
  useEffect(() => {
    setScreenRuntime(fullscreen && !hidden ? rt : null);
    if (!fullscreen) return;
    setCatLook({
      sprite: (pose, facing) => petSprite(pose, facing, STYLE),
      paint: restingPaint(theme),
      eyes: theme?.meow_background,
      yarn: theme?.meow_body,
      subtle: theme?.subtle,
      effects: Object.fromEntries(Object.entries(EFFECT_COLOR).map(([g, name]) => [g, theme?.[name]])),
    });
  }, [rt, fullscreen, hidden, theme]);

  // only a shown floor redraws for the cat (in fullscreen the renderer draws it); in cells until
  // the pixel views come (transitional)
  const render = useSyncExternalStore(shown && rt ? rt.subscribe : noSubscribe, shown && rt ? rt.cellRender : nothing);
  const trace = useCatTraces(shown ? rt : null);
  if (!shown || (!render && !trace)) return null;
  const paint = restingPaint(theme);
  const rowsOf = render ? floorCells(render, columns) : traceCells(trace, columns, Date.now());
  return jsx(Box, {
    flexDirection: "column",
    flexShrink: 0,
    height: FLOOR_ROWS,
    children: rowsOf.map((cells, y) => jsx(FloorRow, { cells, paint }, y)),
  });
}

// Hides the floor for the rest of the session after a throw.
let Boundary = null;
function boundary() {
  if (!Boundary)
    Boundary = class MeowFloorBoundary extends ComponentExport {
      constructor(props) {
        super(props);
        this.state = { failed: false };
      }
      static getDerivedStateFromError() {
        return { failed: true };
      }
      componentDidCatch() {}
      render() {
        return this.state.failed ? null : this.props.children;
      }
    };
  return Boundary;
}

export function MeowFloor() {
  return jsx(boundary(), { children: jsx(Floor, {}) });
}

// The element patch 69 adds to the live status rows: one, made on first use, so their memo holds.
let element = null;
export function meowFloor() {
  element ??= jsx(MeowFloor, {});
  return element;
}
