// Meowcode mascot: a pink-purple cat.
//
// Replaces the old block-glyph mascot. Two entry points are wired into the
// minified tree:
//   MeowMascot  — the 9x3 sprite (was $ge, now Mascot, in ui/components/footer-suggestions.js). Same props:
//                 { pose, color, paint }. `pose` is a named pose, an
//                 { eyes, arms, feet } object, or { facing } for turn frames.
//   MeowWelcome — the onboarding welcome scene (was NX, now MeowWelcome2, in ui/components/meow-welcome.js).
//
// The sprite is drawn with quadrant block glyphs for the outline and a
// body-colored background row for the face, so the eyes/mouth are ordinary
// text glyphs (● ω ‿) that read clearly at this size and exist in common
// terminal fonts.
//
// Animation: the body gets a diagonal pink→purple gradient (palette colours on
// the 16-colour themes). Unless reduced motion is on, a light shimmer sweeps
// across it on mount and then every SHIMMER_EVERY_MS, and now and then the
// cat blinks, swishes its tail or looks around. Between passes the only timer
// running is the one waiting for the next pass.
// Colors come from the theme's `meow_body`, so custom themes still apply; the
// purple end of the gradient is a hue shift of that color.

import { jsx, jsxs } from "./vendor/react/jsx-runtime.js";
import { Box2 as Box, Ansi as Text, useIsScreenReaderEnabled as useIsHidden } from "./vendor/ink/screen-renderer.js";
import { useState, useEffect } from "./vendor/react/react.js";
import { useResolvedTheme, useCurrentTheme as useThemeName } from "./ui/theme/theme-provider.js";
import { chalkInstance as chalk } from "./vendor/chalk/chalk.js";
import { usePrefersReducedMotion } from "./ui/hooks/flags/reduced-motion.js";
import { useOptionalAppState } from "./ui/hooks/session/app-state-context.js";
import { useTerminalSize } from "./ui/hooks/terminal/use-terminal-size.js";

// "rgb(r,g,b)" -> {r, g, b}; kept here rather than imported, so the mascot doesn't depend on
// where upstream's own copy of this helper lives
function parseRgb(color) {
  const m = /rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(color);
  return m ? { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) } : null;
}

export const MASCOT_WIDTH = 9;
export const MASCOT_HEIGHT = 3;

// ---------------------------------------------------------------- sprite art
//
// The cat is drawn one of two ways:
//   sextant  — pixel art on an 18x9 grid, two pixels across and three down per
//              cell (Unicode 13 sextants, 🬀-🬻). Those pixels are close to
//              square, so the ears come out as real triangles and the tail as
//              a curve. Used where the terminal draws sextants itself.
//   quadrant — the original 2x2 block-element art, for every other terminal.
// MEOW_MASCOT_STYLE=sextant|quadrant overrides the detection.
// Either way the middle row's face cells are text (● ω ●) on a body-coloured
// background.

const FACE = {
  open: " ● ω ● ",
  left: "● ω ●  ",
  right: "  ● ω ●",
  closed: " ‿ ω ‿ ",
  wink: " ● ω ‿ ",
  shades: " ■-ω-■ ", // yolo mode
};

export function detectMascotStyle(env = process.env) {
  const forced = env.MEOW_MASCOT_STYLE;
  if (forced === "sextant" || forced === "quadrant") return forced;
  const term = env.TERM ?? "";
  const program = env.TERM_PROGRAM ?? "";
  const sextants =
    term === "xterm-kitty" || env.KITTY_WINDOW_ID !== undefined ||
    term === "xterm-ghostty" || program === "ghostty" ||
    term.startsWith("foot") ||
    program === "WezTerm" ||
    env.WT_SESSION !== undefined;
  return sextants ? "sextant" : "quadrant";
}
const DEFAULT_STYLE = detectMascotStyle();

// ------------------------------------------------------------ sextant art

const PX_W = MASCOT_WIDTH * 2;
const PX_H = MASCOT_HEIGHT * 3;

// Sextant for a cell's 2x3 pixels, bits ordered top-left, top-right,
// middle-left, middle-right, bottom-left, bottom-right. U+1FB00.. skips the
// four patterns that already exist as space, ▌, ▐ and █.
function sextant(bits) {
  if (bits === 0) return " ";
  if (bits === 0b010101) return "▌";
  if (bits === 0b101010) return "▐";
  if (bits === 0b111111) return "█";
  return String.fromCodePoint(0x1fb00 + bits - 1 - (bits > 21) - (bits > 42));
}

// Draws the cat as pixels. The body spans pixel columns [l, r]; the front cat
// is l=2, r=15 and the turn frames narrow and shift it.
//   ears: 2, or 1 for the side-on frame
//   tail: null (hidden behind the body), "rest", or "up" (swish frame)
//   feet: "both", "left", "right" (which paws are on the ground)
//   arms: "down", "up" (both raised beside the ears), "one-up" (right paw)
//   nose: a one-pixel muzzle bump on the right edge (nearly side-on)
//   crouch: the body one pixel lower and the ears flatter (pounce, loaf, sleep)
//   curl: no feet; the tail wraps along the bottom (loaf, sleep)
function drawCat({ l = 2, r = 15, ears = 2, tail = null, feet = "both", arms = "down", nose = false, crouch = false, curl = false }) {
  const px = Array.from({ length: PX_H }, () => Array(PX_W).fill(false));
  const on = (x, y) => {
    if (x >= 0 && x < PX_W && y >= 0 && y < PX_H) px[y][x] = true;
  };
  const span = (a, b, y) => {
    for (let x = a; x <= b; x++) on(x, y);
  };
  const d = crouch ? 1 : 0;
  for (let y = 3 + d; y <= 6 + d; y++) span(l, r, y); // head and body
  span(l + 1, r - 1, 7 + d); // rounded bottom
  // Ears: triangles on the head corners, outer edge straight up.
  // (crouched, they start a row lower and lose their tip into the head)
  for (let y = d; y <= 2 + d; y++) {
    if (ears === 2) {
      span(l, l + y - d, y);
      span(r - y + d, r, y);
    } else span(l + 1, l + 1 + y - d, y);
  }
  if (curl) {
    // the tail comes round the right side and along the bottom
    [[r + 1, 5 + d], [r + 1, 6 + d], [r, 8]].forEach(([x, y]) => on(x, y));
    span(l + 1, r - 1, 8);
    return px;
  }
  if (feet !== "right") span(l + 2, l + 4, 8);
  if (feet !== "left") span(r - 4, r - 2, 8);
  // Tail: out from under the body, then up the right side.
  if (tail) {
    const t = r + 2;
    [[t, 5], [t, 6], [t - 1, 7], [t - 2, 8]].forEach(([x, y]) => on(x, y));
    if (tail === "up") [[t, 3], [t, 4]].forEach(([x, y]) => on(x, y));
  }
  // Raised arms reach up beside the ears from the shoulders.
  if (arms === "up") [[l - 1, 3], [l - 2, 2], [l - 2, 1], [l - 2, 0]].forEach(([x, y]) => on(x, y));
  if (arms === "up" || arms === "one-up")
    [[r + 1, 3], [r + 2, 2], [r + 2, 1], [r + 2, 0]].forEach(([x, y]) => on(x, y));
  if (nose) on(r + 1, 5);
  return px;
}

// Pixels -> rows of { ch, face }. Middle-row cells that lie wholly inside the
// body are face cells and show `face` (padded/trimmed to fit) instead.
function cellsFromPixels(px, { l, r, face = "" }, mirrored = false) {
  const first = Math.ceil(l / 2);
  const last = Math.floor((r + 1) / 2) - 1;
  const width = last - first + 1;
  let text = [...face.padEnd(width).slice(0, width)];
  if (mirrored) text = text.reverse();
  return Array.from({ length: MASCOT_HEIGHT }, (_, cy) =>
    Array.from({ length: MASCOT_WIDTH }, (_, cx) => {
      if (cy === 1 && cx >= first && cx <= last) return { ch: text[cx - first], face: true };
      let bits = 0;
      for (let i = 0; i < 6; i++)
        if (px[cy * 3 + (i >> 1)][cx * 2 + (i & 1)]) bits |= 1 << i;
      return { ch: sextant(bits), face: false };
    }),
  );
}

const FRONT = { l: 2, r: 15 };

function sextantCells(spec) {
  const full = { ...FRONT, ...spec };
  return cellsFromPixels(drawCat(full), full);
}

// The pet's poses (meow-pet/sprites.js) draw through this: `spec` is drawCat's options plus
// `face`; `mirror` turns the cat to face left and `flip` turns it upside down.
export function catPixels(spec, { mirror = false, flip = false } = {}) {
  const full = { ...FRONT, ...spec };
  let px = drawCat(full);
  if (flip) px = px.reverse();
  if (!mirror) return cellsFromPixels(px, full);
  px = px.map((row) => row.reverse());
  return cellsFromPixels(px, { ...full, l: PX_W - 1 - full.r, r: PX_W - 1 - full.l }, true);
}

// Turn frames, facing right. The left ones are mirror images.
const SEXTANT_FACING_RIGHT = {
  "right-12": { l: 2, r: 15, face: "  ● ω ●", tail: "rest" },
  "right-30": { l: 4, r: 15, face: "  ● ω " },
  "right-55": { l: 6, r: 15, face: "  ● ω" },
  "right-75": { l: 8, r: 15, face: "   ●", nose: true },
  edge: { l: 8, r: 13, ears: 1 },
  "back-105": { l: 6, r: 13, tail: "rest" },
  "back-125": { l: 6, r: 15, tail: "rest" },
  "back-150": { l: 4, r: 15, tail: "rest" },
  back: { l: 2, r: 15, tail: "rest" },
};

function sextantFacing(facing) {
  const left = facing.startsWith("left-");
  const spec = SEXTANT_FACING_RIGHT[left ? facing.replace("left", "right") : facing];
  if (!spec) return null;
  if (!left) return sextantCells(spec);
  const px = drawCat(spec).map((row) => row.reverse());
  return cellsFromPixels(px, { ...spec, l: PX_W - 1 - spec.r, r: PX_W - 1 - spec.l }, true);
}

// ----------------------------------------------------------- quadrant art

const EARS = " ▗▙▖ ▗▟▖ ";
const ROW0 = {
  down: EARS,
  up: "▐▗▙▖ ▗▟▖▌", // both paws raised beside the ears
  "one-up": " ▗▙▖ ▗▟▖▌",
};
const CHIN = {
  both: " ▝▀▀▀▀▀▘ ",
  left: " ▝▀▀▀▀▀  ",
  right: "  ▀▀▀▀▀▘ ",
};

// Rows use `{...}` to mark cells drawn as face: body-colored background with
// dark glyphs on top. Everything else is drawn in the body color.
const FACING_RIGHT = {
  "right-12": [EARS, "▐{  ● ω ●}▌", CHIN.both],
  "right-30": ["  ▗▙▖▗▟▖ ", " ▐{  ● ω }▌", " ▝▀▀▀▀▀▘ "],
  "right-55": ["  ▗▙▖▗▟▖ ", "  ▐{  ● ω}▌", "  ▝▀▀▀▀▀▘"],
  "right-75": ["   ▗▙▖▟▖ ", "   ▐{   ●}▙", "   ▝▀▀▀▀▘"],
  edge: ["   ▗▙▟▖  ", "   ▐{   }▌ ", "   ▝▀▀▀▘ "],
  "back-105": ["  ▗▙▖▟▖  ", "  ▐{    }▌ ", "  ▝▀▀▀▀▜▖"],
  "back-125": ["  ▗▙▖▗▟▖ ", "  ▐{     }▌", "  ▝▀▀▀▀▜▖"],
  "back-150": [" ▗▙▖ ▗▟▖ ", " ▐{      }▌", " ▝▀▀▀▀▀▜▖"],
  back: [EARS, "▐{       }▌", " ▝▀▀▀▀▀▜▖"],
};

const MIRROR = Object.fromEntries(
  [..."▘▝▖▗▌▐▛▜▙▟▞▚{}"].map((c, i) => [c, "▝▘▗▖▐▌▜▛▟▙▚▞}{"[i]]),
);
const mirrorRow = (row) =>
  [...row].reverse().map((c) => MIRROR[c] ?? c).join("");

export const FACING = { ...FACING_RIGHT };
for (const k of ["right-12", "right-30", "right-55", "right-75"])
  FACING[k.replace("right", "left")] = FACING_RIGHT[k].map(mirrorRow);

// "▐{ ● ω ● }▌" -> [{ ch, face }]
function parseRow(row) {
  const cells = [];
  let face = false;
  for (const ch of row) {
    if (ch === "{") face = true;
    else if (ch === "}") face = false;
    else cells.push({ ch, face });
  }
  return cells;
}

// Quadrant rows in the `{...}` notation -> cells; `mirror` turns the cat to face left.
export function catRows(rows, { mirror = false } = {}) {
  return (mirror ? rows.map(mirrorRow) : rows).map(parseRow);
}

// ------------------------------------------------------------------ poses

export const NAMED_POSES = {
  default: { eyes: "open", arms: "down", feet: "both" },
  "arms-up": { eyes: "open", arms: "up", feet: "both" },
  "look-left": { eyes: "left", arms: "down", feet: "both" },
  "look-right": { eyes: "right", arms: "down", feet: "both" },
};

// pose: a named pose, { eyes, arms, feet, tail? }, or { facing }.
// Returns MASCOT_HEIGHT rows of MASCOT_WIDTH { ch, face } cells.
export function spriteCells(pose, style = DEFAULT_STYLE) {
  const sextants = style === "sextant";
  if (pose && typeof pose === "object" && "facing" in pose) {
    if (sextants) return sextantFacing(pose.facing) ?? sextantFacing("right-12");
    return (FACING[pose.facing] ?? FACING["right-12"]).map(parseRow);
  }
  const p = (typeof pose === "string" ? NAMED_POSES[pose] : pose) ?? NAMED_POSES.default;
  const face = FACE[p.eyes] ?? FACE.open;
  if (sextants)
    return sextantCells({
      face,
      tail: p.tail === "up" ? "up" : "rest",
      feet: CHIN[p.feet] ? p.feet : "both",
      arms: ROW0[p.arms] ? p.arms : "down",
    });
  return [ROW0[p.arms] ?? ROW0.down, `▐{${face}}▌`, CHIN[p.feet] ?? CHIN.both].map(parseRow);
}

// ------------------------------------------------------------------- colour

const WHITE = { r: 255, g: 255, b: 255 };
const mix = (a, b, t) => ({
  r: a.r + (b.r - a.r) * t,
  g: a.g + (b.g - a.g) * t,
  b: a.b + (b.b - a.b) * t,
});
// Quantise so a full shimmer pass only ever produces a few dozen distinct
// colours (each distinct colour is an entry in the renderer's style pool).
const q = (v) => Math.max(0, Math.min(255, Math.round(v / 8) * 8));
const css = (c) => `rgb(${q(c.r)},${q(c.g)},${q(c.b)})`;

function rgbToHsl({ r, g, b }) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return { h, s, l };
}
function hslToRgb({ h, s, l }) {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
    : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

// The purple end of the gradient: rotate the body hue ~45° toward violet.
export function gradientPartner(base) {
  const hsl = rgbToHsl(base);
  return hslToRgb({ h: hsl.h - 45, s: Math.min(1, hsl.s * 1.05), l: hsl.l });
}

// Gradient position for a cell: 0 at top-left, 1 at bottom-right.
const along = (x, y) => (x + y * 2) / (MASCOT_WIDTH - 1 + (MASCOT_HEIGHT - 1) * 2);

// progress: shimmer pass progress in [0,1], or null when no pass is running.
export function shimmerPaint(base, progress) {
  const partner = gradientPartner(base);
  const cache = new Map();
  return (x, y) => {
    const key = x * 8 + y;
    let out = cache.get(key);
    if (out !== undefined) return out;
    const u = along(x, y);
    let c = mix(base, partner, u);
    if (progress !== null) {
      const centre = -0.35 + 1.7 * progress;
      const glow = Math.exp(-(((u - centre) / 0.16) ** 2));
      c = mix(c, WHITE, 0.55 * glow);
    }
    out = css(c);
    cache.set(key, out);
    return out;
  };
}

// 16-colour themes: the same idea with palette colours. The body splits into
// the theme colour and a deeper partner along the diagonal, and the shimmer is
// a bright-white glint.
const ANSI_PARTNER = {
  "ansi:magentaBright": "ansi:magenta",
  "ansi:magenta": "ansi:blue",
  "ansi:redBright": "ansi:magentaBright",
  "ansi:red": "ansi:magenta",
};
export function ansiShimmerPaint(themeColor, progress) {
  const partner = ANSI_PARTNER[themeColor] ?? themeColor;
  return (x, y) => {
    const u = along(x, y);
    if (progress !== null) {
      const centre = -0.35 + 1.7 * progress;
      if (Math.abs(u - centre) < 0.09) return "ansi:whiteBright";
    }
    return u > 0.62 ? partner : themeColor;
  };
}

function resolveRgb(theme, color) {
  const value = theme?.[color] ?? color;
  return typeof value === "string" ? parseRgb(value) : null;
}

// The resting cat's paint (no shimmer) for `theme` and `color`, as MeowMascot picks it: the
// gradient in truecolor, the palette pair on 16-colour themes, else the plain colour. The living
// cat (meow-pet/) draws its own sprite cells with it.
export function restingPaint(theme, color = "meow_body") {
  const base = resolveRgb(theme, color);
  const themeValue = theme?.[color];
  if ((chalk.level ?? 0) >= 3 && base !== null) return shimmerPaint(base, null);
  if (typeof themeValue === "string" && themeValue.startsWith("ansi:")) return ansiShimmerPaint(themeValue, null);
  return () => color;
}

// --------------------------------------------------------------- animation

const FRAME_MS = 70;
const SHIMMER_FRAMES = 22; // ~1.5s per pass
const SHIMMER_EVERY_MS = 14000;

// Idle fidgets: each is a list of [pose overrides, ms] steps, played between
// shimmer passes. The last step returns to the resting cat. (The tail swish
// only shows in sextant style; the quadrant cat has no tail.)
const FIDGETS = [
  { weight: 5, steps: [[{ eyes: "closed" }, 160]] }, // blink
  { weight: 3, steps: [[{ tail: "up" }, 220], [{}, 180], [{ tail: "up" }, 220]] }, // tail swish
  { weight: 2, steps: [[{ eyes: "left" }, 700], [{}, 160], [{ eyes: "right" }, 700]] }, // look around
];
function pickFidget() {
  const total = FIDGETS.reduce((n, f) => n + f.weight, 0);
  let r = Math.random() * total;
  for (const f of FIDGETS) if ((r -= f.weight) < 0) return f.steps;
  return FIDGETS[0].steps;
}

// Drives the idle animation. Returns { progress, fidget } where fidget is a
// pose override for the resting cat, or null.
function useIdleAnimation(enabled) {
  const [state, setState] = useState({ progress: enabled ? 0 : null, fidget: null });
  useEffect(() => {
    if (!enabled) {
      setState({ progress: null, fidget: null });
      return;
    }
    let timer;
    let stopped = false;
    const later = (fn, ms) => {
      timer = setTimeout(() => { if (!stopped) fn(); }, ms);
      timer.unref?.();
    };
    let frame = 0;
    const shimmer = () => {
      frame++;
      if (frame > SHIMMER_FRAMES) {
        setState((s) => ({ ...s, progress: null }));
        idle(SHIMMER_EVERY_MS);
        return;
      }
      setState((s) => ({ ...s, progress: frame / SHIMMER_FRAMES }));
      later(shimmer, FRAME_MS);
    };
    // Between shimmer passes, fidget (blink, swish, flick) at random moments.
    const idle = (remaining) => {
      const wait = 3500 + Math.random() * 4000;
      const steps = pickFidget();
      const duration = steps.reduce((n, [, ms]) => n + ms, 0);
      if (wait + duration >= remaining) {
        later(() => { frame = 0; shimmer(); }, remaining);
        return;
      }
      const play = (i) => {
        if (i === steps.length) {
          setState((s) => ({ ...s, fidget: null }));
          idle(remaining - wait - duration);
          return;
        }
        const [fidget, ms] = steps[i];
        setState((s) => ({ ...s, fidget }));
        later(() => play(i + 1), ms);
      };
      later(() => play(0), wait);
    };
    setState({ progress: 0, fidget: null });
    later(shimmer, FRAME_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [enabled]);
  return state;
}

const yoloSelector = (state) => state?.toolPermissionContext?.mode === "bypassPermissions";

// Sunglasses replace the eyes of a front-facing pose (a blink or a glance doesn't show through
// them); turn frames, drawn side-on, keep their own faces.
export function withShades(pose, yolo) {
  if (!yolo || (pose && typeof pose === "object" && "facing" in pose)) return pose;
  const p = (typeof pose === "string" ? NAMED_POSES[pose] : pose) ?? NAMED_POSES.default;
  return { ...p, eyes: "shades" };
}

function isDefaultPose(pose) {
  return pose === undefined || pose === "default";
}

// ------------------------------------------------------------------- sprite

function SpriteRow({ cells, row, paint, eyeColor }) {
  // Merge adjacent cells with the same colour and face-ness into one <Text>.
  const spans = [];
  cells.forEach(({ ch, face }, x) => {
    const color = paint(x, row);
    const last = spans.at(-1);
    if (last && last.face === face && (last.color === color || (!face && ch === " ")))
      last.text += ch;
    else spans.push({ text: ch, face, color });
  });
  return jsx(Text, {
    children: spans.map((s, i) =>
      s.face
        ? jsx(Text, { color: eyeColor, backgroundColor: s.color, children: s.text }, i)
        : jsx(Text, { color: s.color, children: s.text }, i),
    ),
  });
}

// shimmer: a shimmer pass's progress in [0,1] (or null for none) from a caller that animates the
// cat itself, such as /update's chat messages; the cat then runs no timers of its own.
export function MeowMascot(props = {}) {
  const { pose = "default", color = "meow_body", paint, animate = true, shimmer } = props;
  const scripted = shimmer !== undefined;
  const hidden = useIsHidden();
  const theme = useResolvedTheme();
  const reducedMotion = usePrefersReducedMotion();
  // a session in yolo mode gets a cat in sunglasses; outside the app (onboarding) there is no
  // mode and the cat looks as always
  const yolo = useOptionalAppState(yoloSelector) === true;
  const base = resolveRgb(theme, color);
  const truecolor = (chalk.level ?? 0) >= 3 && base !== null;
  const themeValue = theme?.[color];
  const ansi = !truecolor && typeof themeValue === "string" && themeValue.startsWith("ansi:");
  // Only animate the resting cat. Scripted sequences (jumps, turns, the ultra
  // wand glow) pass their own pose/paint and stay in charge.
  const live = animate && !scripted && (truecolor || ansi) && !reducedMotion && !paint && !hidden;
  const { progress, fidget } = useIdleAnimation(live);
  if (hidden) return null;

  let shownPose = pose;
  if (live && fidget && isDefaultPose(pose)) shownPose = { ...NAMED_POSES.default, ...fidget };
  shownPose = withShades(shownPose, yolo);

  const shown = reducedMotion ? null : scripted ? shimmer : progress;
  const painter =
    paint ??
    (truecolor ? shimmerPaint(base, shown) : ansi ? ansiShimmerPaint(themeValue, shown) : () => color);
  const eyeColor = "meow_background";
  const rows = spriteCells(shownPose);
  return jsx(Box, {
    flexDirection: "column",
    flexShrink: 0,
    children: rows.map((cells, y) =>
      jsx(SpriteRow, { cells, row: y, paint: painter, eyeColor }, y),
    ),
  });
}

// ----------------------------------------------------------- welcome scene

const SCENE_WIDTH = 58;
const SCENE_MIN_ROWS = 30;

// Star positions (col,row) around the cat; each twinkles on its own phase.
const STARS = [
  [6, 0], [19, 1], [44, 0], [52, 2], [3, 3], [13, 4], [40, 4], [55, 5],
  [27, 0], [34, 1], [9, 6], [48, 6],
];
const TWINKLE = ["·", "+", "*", "+", "·", " "];

function useTwinkle(enabled) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => setTick((n) => n + 1), 260);
    t.unref?.();
    // Twinkle for a while after the welcome screen appears, then hold still.
    const stop = setTimeout(() => clearInterval(t), 12000);
    stop.unref?.();
    return () => { clearInterval(t); clearTimeout(stop); };
  }, [enabled]);
  return tick;
}

// version: the release, which patch 11 reads from upstream's welcome module (the bundler inlines it
// there, and an added file has no copy of its own)
export function MeowWelcome({ version } = {}) {
  const hidden = useIsHidden();
  const { rows } = useTerminalSize();
  const theme = useResolvedTheme();
  const reducedMotion = usePrefersReducedMotion();
  const truecolor = (chalk.level ?? 0) >= 3;
  const tick = useTwinkle(!hidden && !reducedMotion);
  useThemeName(); // re-render on theme switch

  const title = jsxs(Text, {
    children: [
      jsx(Text, { color: "meow_body", bold: true, children: "Welcome to Meowcode" }),
      " ",
      ...(version ? [jsxs(Text, { dimColor: true, children: ["v", version] })] : []),
    ],
  });
  if (hidden || rows < SCENE_MIN_ROWS) return title;

  const base = resolveRgb(theme, "meow_body");
  const partner = base ? gradientPartner(base) : null;
  const ruleColor = (i) =>
    base && truecolor ? css(mix(base, partner, i / (SCENE_WIDTH - 1))) : "meow_body";
  // Truecolor: a soft lilac. Otherwise dim the theme colour.
  const tinted = Boolean(base && truecolor);
  const starColor = tinted ? css(mix(partner, { r: 90, g: 80, b: 110 }, 0.45)) : "meow_body";
  const rule = (key) =>
    jsx(Text, {
      children: Array.from({ length: SCENE_WIDTH }, (_, i) =>
        jsx(Text, { color: ruleColor(i), children: i % 2 ? "·" : "." }, i),
      ),
    }, key);

  // Sky: 7 rows of twinkling stars with the cat sitting in the middle rows.
  const SKY_ROWS = 7;
  const catRow = SKY_ROWS - MASCOT_HEIGHT; // sits right on the cushion
  const catCol = Math.floor((SCENE_WIDTH - MASCOT_WIDTH) / 2);
  const sky = [];
  for (let y = 0; y < SKY_ROWS; y++) {
    const line = Array(SCENE_WIDTH).fill(" ");
    STARS.forEach(([sx, sy], i) => {
      if (sy === y) line[sx] = reducedMotion ? "·" : TWINKLE[(tick + i * 2) % TWINKLE.length];
    });
    const inCat = y >= catRow && y < catRow + MASCOT_HEIGHT;
    const left = line.slice(0, inCat ? catCol : SCENE_WIDTH).join("");
    const right = inCat ? line.slice(catCol + MASCOT_WIDTH).join("") : "";
    sky.push({ left, right, inCat });
  }
  const cushion = " ".repeat(catCol - 1) + "▔".repeat(MASCOT_WIDTH + 2);
  const band = sky.slice(catRow, catRow + MASCOT_HEIGHT);
  const column = (side) =>
    jsx(Box, {
      flexDirection: "column",
      flexShrink: 0,
      children: band.map((s, i) => jsx(Text, { color: starColor, dimColor: !tinted, children: s[side] }, i)),
    });
  const skyLine = (s, y) =>
    jsx(Text, { color: starColor, dimColor: !tinted, children: s.left }, `sky${y}`);

  return jsxs(Box, {
    flexDirection: "column",
    children: [
      title,
      rule("top"),
      jsx(Text, { children: " " }),
      ...sky.slice(0, catRow).map(skyLine),
      jsxs(Box, {
        flexDirection: "row",
        children: [column("left"), jsx(MeowMascot, {}), column("right")],
      }, "cat"),
      ...sky.slice(catRow + MASCOT_HEIGHT).map((s, i) => skyLine(s, catRow + MASCOT_HEIGHT + i)),
      jsx(Text, { color: starColor, dimColor: !tinted, children: cushion }),
      rule("bottom"),
    ],
  });
}
