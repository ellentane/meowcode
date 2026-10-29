// The cat's gait: how the brain's wish to walk or run becomes a ground speed and a neko frame.
//
// The run is the neko's two frames, E1 (stretch) and E2 (gather), at a fixed distance each: 11 px
// in flight, with the cat a sprite pixel up, and 8 px gathered. It sets off from a held gather,
// eases in, brakes evenly towards a mark (37.5 px/s at the mark), skids about one sprite pixel on
// the gather frame, then scratches a wall or stands. Reversing while moving skids and turns
// through the two south frames before setting off the other way. The phases are still, antic,
// run, skid, scratch, turn and air. Pure: stepGait returns a new gait and moves nothing itself;
// the body integrates the ground speed it is given. `left` is the distance to the mark measured
// along `walk`: positive while the mark is ahead that way, negative once it is behind, null with
// no mark (callers pass (markX - x) * walk; while walk is 0 it is measured along the way the cat
// was going). It must keep being supplied through the skid for the scratch to fire. A cat at its
// mark stays still while walk is held toward the mark; walking the other way sets off.


export const RUN_PX = 70; // px/s at scale 2
export const WALK_PX = 35;
const S = 2; // one sprite pixel, in px

const ANTIC = 0.14; // s held on the gather frame before setting off
const EASE = 0.2; // s to reach full speed
const BRAKE_V = 37.5; // px/s at the mark
const BRAKE_A = 58.2; // px/s², the braking before it
const SKID = 0.16;
const SCRATCH = 0.5;
const TURN = 0.24;

export const newGait = () => ({ phase: "still", t: 0, step: 0, dir: 1, x0: 0, v: 0, v0: 0, kicked: false });

// three hard dust pixels on the sprite grid, two heights, drifting at vx
const puffs = (x, vx) => [0, 1, 2].map((i) => ({ x: x + (i - 1) * 2 * S, y: i % 2 ? -S : 0, vx }));

// One step of dt seconds. walk -1|0|1 is the way the brain wants to go, run its pace, `left` the px
// to the mark ahead (null: none) and `wall` that the mark is against a wall, grounded and vy come
// from the body, x is its left px. Returns { g, vx, name, rise, dust }: the ground speed (null in
// the air, where the body keeps its own), the frame (null when the pose decides), how many px
// the cat is lifted, and the dust to start, in x's coordinates, y from the foot line (negative is up).
export function stepGait(prev, dt, { walk, run, left, wall, grounded, vy, x }) {
  const g = { ...prev };
  const dust = [];
  const out = (vx, name = null, rise = 0) => ({ g, vx, name, rise, dust });

  if (!grounded) {
    if (g.phase !== "air") {
      // a jump out of the run keeps the run's pace for the landing
      if (g.phase !== "run") Object.assign(g, { t: 0, step: 0, kicked: false, x0: x });
      g.phase = "air";
    }
    if (walk !== 0) g.dir = walk;
    return out(null, `${vy < 0 ? "N" : "S"}${g.dir > 0 ? "E" : "W"}1`);
  }
  if (g.phase === "air") {
    g.phase = walk !== 0 ? "run" : "still";
    if (g.phase === "still") Object.assign(g, { t: 0, v: 0 });
  }

  if (g.phase === "antic") {
    if (walk === 0) g.phase = "still";
    else g.dir = walk;
  }
  if (g.phase === "still") {
    // at the mark and still walking into it: stay put rather than set off to skid again
    if (walk === 0 || (walk === g.dir && left != null && left <= 0.01)) return out(0);
    Object.assign(g, { phase: "antic", t: 0, dir: walk });
  }

  const east = g.dir > 0;
  const side = east ? "E" : "W";
  const startSkid = (at) => {
    Object.assign(g, { phase: "skid", t: 0, v0: g.v });
    dust.push(...puffs(at + (east ? 52 : 12), g.dir * 20));
  };
  if (g.phase === "run" && (walk === 0 || walk === -g.dir)) startSkid(x);
  g.t += dt;

  if (g.phase === "antic") {
    if (g.t >= ANTIC) Object.assign(g, { phase: "run", t: 0, step: 0.6, kicked: false, x0: x, v: 0 });
    return out(0, `${side}2`);
  }

  if (g.phase === "run") {
    const ahead = left == null ? Infinity : Math.max(0, left);
    const v = Math.min((run ? RUN_PX : WALK_PX) * Math.min(1, g.t / EASE), Math.sqrt(BRAKE_V ** 2 + 2 * BRAKE_A * ahead));
    const move = Math.min(v * dt, ahead);
    const at = x + g.dir * move;
    g.v = v;
    g.step += move / (Math.floor(g.step) % 2 === 0 ? 11 : 8);
    const flight = Math.floor(g.step) % 2 === 0;
    // dust once the cat has moved off its mark by a whole sprite pixel
    if (!g.kicked && Math.abs(at - g.x0) >= S) {
      g.kicked = true;
      dust.push(...puffs(at + (east ? 14 : 50), -g.dir * 20));
    }
    if (left != null && ahead - move <= 0.01) startSkid(at);
    return out(dt > 0 ? g.dir * move / dt : 0, `${side}${flight ? 1 : 2}`, flight ? S : 0);
  }

  if (g.phase === "skid") {
    const k = Math.min(1, g.t / SKID);
    const vx = g.dir * g.v0 * (1 - k) ** 2;
    if (k >= 1) {
      const atMark = wall && left != null && left <= 0.01;
      g.t = 0;
      g.phase = atMark ? "scratch" : walk === -g.dir ? "turn" : "still";
    }
    return out(vx, `${side}2`);
  }

  if (g.phase === "scratch") {
    const name = `wall${side}${Math.floor(g.t * 8) % 2 ? 2 : 1}`;
    if (g.t >= SCRATCH) Object.assign(g, { phase: "still", t: 0 });
    return out(0, name);
  }

  // turn
  const seq = east ? ["SE1", "SW1"] : ["SW1", "SE1"];
  const name = seq[Math.min(seq.length - 1, Math.floor((g.t / TURN) * seq.length))];
  if (g.t >= TURN) Object.assign(g, { phase: "antic", dir: -g.dir, t: 0, step: 0, x0: x });
  return out(0, name);
}
