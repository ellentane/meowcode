// The cat's gait: how the brain's wish to walk or run becomes a ground speed and a neko frame.
//
// The run is the neko's two frames, E1 (stretch) and E2 (gather), at a fixed distance each: 11 px
// in flight, with the cat a sprite pixel up (at a run; at a walk it stays on the ground), and 8 px
// gathered. It sets off from a held gather,
// eases in, brakes evenly towards a mark (37.5 px/s at the mark), skids about one sprite pixel on
// the gather frame, then scratches a wall or stands. Reversing while moving skids and turns
// through the frame facing you before setting off the other way. In the air it leaps and dives
// on the diagonal frames while it moves sideways; straight up, a jump it meant is the frame
// reaching up the wall (any other hop, like the one before a drop through the floor, the alert
// frame) and straight down it falls on the one coming toward you. Walking off onto a floor a few
// px lower (the next window's) is a step of the run, not a dive. The phases are still, antic,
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
const SCRATCH = 1.2; // long enough to read as scratching, not a flicker
const SCRATCH_HZ = 5;
const SIDEWAYS = 10; // px/s in the air that count as moving sideways
const STEP_DOWN = 0.1; // s off the ground without a jump that are still a step (down to a floor a few px lower)
const TURN = 0.24;

export const newGait = () => ({ phase: "still", t: 0, step: 0, dir: 1, x0: 0, v: 0, v0: 0, kicked: false });

// three hard dust pixels on the sprite grid, two heights, drifting at vx
const puffs = (x, vx) => [0, 1, 2].map((i) => ({ x: x + (i - 1) * 2 * S, y: i % 2 ? -S : 0, vx }));

// One step of dt seconds. walk -1|0|1 is the way the brain wants to go, run its pace, jump the px
// it means to jump now (0: none), `left` the px to the mark ahead (null: none) and `wall` that the
// mark is against a wall, grounded and vy come from the body, vx its speed (px/s; in the air it
// says whether the cat moves sideways), x its left px. Returns { g, vx, name, rise, dust }: the
// ground speed (null in the air, where the body keeps its own), the frame (null when the pose
// decides), how many px the cat is lifted, and the dust to start, in x's coordinates, y from the
// foot line (negative is up).
export function stepGait(prev, dt, { walk, run, jump = 0, left, wall, grounded, vy, vx = 0, x }) {
  const g = { ...prev };
  const dust = [];
  const out = (vx, name = null, rise = 0) => ({ g, vx, name, rise, dust });

  if (!grounded) {
    if (g.phase !== "air") {
      // a jump out of the run keeps the run's pace for the landing
      const running = g.phase === "run";
      if (!running) Object.assign(g, { t: 0, step: 0, kicked: false, x0: x });
      // off the ground without a jump: for a moment it is still a step, the run's or none at all
      Object.assign(g, { phase: "air", air: 0, stepped: vy >= 0 ? (running ? "run" : "stand") : null });
    }
    g.air = (g.air ?? 0) + dt;
    if (g.stepped && g.air <= STEP_DOWN) {
      if (g.stepped !== "run") return out(null);
      const flight = Math.floor(g.step) % 2 === 0;
      return out(null, `${g.dir > 0 ? "E" : "W"}${flight ? 1 : 2}`, flight && g.v > WALK_PX + 1 ? S : 0);
    }
    // it faces the way it flies, else the way it wants to go
    if (Math.abs(vx) >= SIDEWAYS) g.dir = Math.sign(vx);
    else if (walk !== 0) g.dir = walk;
    // straight up: a jump it meant reaches up the wall, its back to you; another hop is a start
    if (Math.abs(vx) < SIDEWAYS) return out(null, vy < 0 ? (g.leap ? "N1" : "alert") : "S1");
    return out(null, `${vy < 0 ? "N" : "S"}${g.dir > 0 ? "E" : "W"}1`);
  }
  if (g.phase === "air") {
    g.phase = walk !== 0 ? "run" : "still";
    g.leap = false;
    if (g.phase === "still") Object.assign(g, { t: 0, v: 0 });
  }
  if (jump > 0) g.leap = true; // the body takes off this step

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
    // off the ground in the stretch only at a run: walking, a foot is always down
    return out(dt > 0 ? g.dir * move / dt : 0, `${side}${flight ? 1 : 2}`, flight && v > WALK_PX + 1 ? S : 0);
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
    const name = `wall${side}${Math.floor(g.t * SCRATCH_HZ * 2) % 2 ? 2 : 1}`;
    if (g.t >= SCRATCH) Object.assign(g, { phase: "still", t: 0 });
    return out(0, name);
  }

  // turn: it faces you on the way round, crouched
  const name = "S2";
  if (g.t >= TURN) Object.assign(g, { phase: "antic", dir: -g.dir, t: 0, step: 0, x0: x });
  return out(0, name);
}
