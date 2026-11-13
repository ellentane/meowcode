// The living cat's poses, drawn with the mascot's own art (meow-mascot.js): sextant pixel art
// where the terminal draws sextants, quadrant blocks elsewhere. Every pose is MASCOT_HEIGHT rows
// of MASCOT_WIDTH { ch, face } cells; facing left is the mirror image of facing right.

import { catPixels, catRows } from "../meow-mascot.js";

const EARS = " ▗▙▖ ▗▟▖ ";
const LOW_EARS = " ▗▄▖ ▗▄▖ ";
const ARM_UP = " ▗▙▖ ▗▟▖▌";
const CHIN = " ▝▀▀▀▀▀▘ ";

// Faces are the middle row's text: eyes, mouth, eyes.
const OPEN = " ● ω ● ";
const AHEAD = "  ● ω ●"; // looking the way it walks
const CLOSED = " ‿ ω ‿ ";

const POSES = {
  stand: { sextant: { face: OPEN, tail: "rest" }, quadrant: [EARS, `▐{${OPEN}}▌`, CHIN] },
  walk1: { sextant: { face: AHEAD, tail: "rest", feet: "left" }, quadrant: [EARS, `▐{${AHEAD}}▌`, " ▝▀▀▀▀▀  "] },
  walk2: { sextant: { face: AHEAD, tail: "up", feet: "right" }, quadrant: [EARS, `▐{${AHEAD}}▌`, "  ▀▀▀▀▀▘ "] },
  spin: { sextant: { face: AHEAD, tail: "up", feet: "right" }, quadrant: [EARS, `▐{${AHEAD}}▌`, "  ▀▀▀▀▀▘ "] }, // chasing its tail: walk2, turned left and right by the brain
  sit: { sextant: { face: OPEN }, quadrant: [EARS, `▐{${OPEN}}▌`, " ▝▀▀▀▀▀▜▖"] },
  loaf: { sextant: { face: OPEN, crouch: true, curl: true }, quadrant: [LOW_EARS, `▐{${OPEN}}▌`, "▝▀▀▀▀▀▀▀▘"] },
  sleep: { sextant: { face: CLOSED, crouch: true, curl: true }, quadrant: [LOW_EARS, `▐{${CLOSED}}▌`, "▝▀▀▀▀▀▀▀▜"] },
  stretch: { sextant: { face: CLOSED, tail: "up", arms: "up" }, quadrant: ["▐▗▙▖ ▗▟▖▌", `▐{${CLOSED}}▌`, CHIN] },
  crouch: { sextant: { face: AHEAD, tail: "rest", crouch: true }, quadrant: [LOW_EARS, `▐{${AHEAD}}▌`, CHIN] },
  groom: { sextant: { face: " ‿ ω ● ", tail: "rest", arms: "one-up" }, quadrant: [ARM_UP, "▐{ ‿ ω ● }▌", CHIN] },
  type: { sextant: { face: AHEAD, arms: "one-up" }, quadrant: [ARM_UP, `▐{${AHEAD}}▌`, CHIN] },
  roll: { sextant: { face: OPEN }, flip: true, quadrant: [" ▗▄▄▄▄▄▖ ", `▐{${OPEN}}▌`, " ▝▛▘ ▝▜▘ "] },
  "look-up": { sextant: { face: " ° ω ° ", tail: "rest" }, quadrant: [EARS, "▐{ ° ω ° }▌", CHIN] },
  startled: { sextant: { face: " O ω O ", tail: "up" }, quadrant: [EARS, "▐{ O ω O }▌", CHIN] },
};

export const PET_POSES = Object.keys(POSES);

const cache = new Map();

// pose: one of PET_POSES (anything else draws "stand"); facing: "left" | "right";
// style: "sextant" | "quadrant". Cached, so callers must not change the cells.
export function petSprite(pose, facing, style) {
  const key = `${pose}/${facing}/${style}`;
  let cells = cache.get(key);
  if (!cells) {
    const p = POSES[pose] ?? POSES.stand;
    const mirror = facing === "left";
    cells = style === "sextant" ? catPixels(p.sextant, { mirror, flip: p.flip }) : catRows(p.quadrant, { mirror });
    cache.set(key, cells);
  }
  return cells;
}
