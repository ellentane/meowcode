// What the cat can do. Each behavior scores itself from the context the brain builds every step
// (senses, inner state, recent cues) and, while it runs, turns into an intent for the body:
// { walk: -1|0|1, run, jump, left, wall, pose, face, drop, climb, down, out }. "done" hands the
// choice back to the brain. drop, climb and down take it through the floor, out the top and down
// off a ledge; out says it means to leave by the side it walks to (body.js).
// Distances are room pixels: jump is px of apex, `left` the px to the mark the cat walks to (along
// the way it goes) and `wall` that the cat means to scratch the closed side its mark is against,
// so the gait brakes on it and scratches. Only a wander that set out for a wall says so: a mark
// that merely ends up at a side (the prompt, the yarn, a pace) stops there without scratching. An
// effect's dx/dy are px from the cat's top-left.
//
// calm: allowed while you type or a reply streams (adaptive), and at all times in the calm
// setting. priority: a reaction that may cut short the minimum hold of whatever runs (startle,
// being petted, its name, a session waiting for you).
//
// ctx: { t, dt, random, snap, mode, inner, body, world, data, s, noWalk, promptX,
//        cued(name, seconds) -> boolean, effect(glyph, dx, dy, ttl) }
// `data` belongs to the running behavior; `s` is the brain's working state (yarn, tool, spot).

import { CAT_W, UX, UY, WALK, RUN } from "./body.js";

const MID = CAT_W / 2;
const READS = new Set(["Read", "Grep", "Glob", "WebFetch", "WebSearch"]);
const WRITES = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);

const between = (ctx, a, b) => a + ctx.random() * (b - a);
const midOf = (ctx) => ctx.body.x + MID;
const clampMid = (ctx, m) => Math.min(Math.max(m, MID), Math.max(MID, ctx.world.width - MID));

// Whether middle `m` is within 2 px of a side with no exit.
function atWall(ctx, m) {
  const exits = ctx.world.exits ?? {};
  return (!exits.left && m - MID <= 2) || (!exits.right && m + MID >= ctx.world.width - 2);
}

// The mark at middle `m` as the gait reads it: `left`, the px to it along walk (along the way the
// gait is going while walk is 0), and `wall`, whether it scratches there (`scratch` and at a wall).
function toMark(ctx, m, walk, scratch = false) {
  return { left: (m - midOf(ctx)) * (walk || ctx.s.gait?.dir || 1), wall: scratch && atWall(ctx, m) };
}

// An intent that walks the cat's middle to `target`; `arrived` once within 2 px (on it, when it is
// to scratch the wall there: it runs right into it). It keeps saying where the mark is after it
// arrives, so the gait can finish its stop there.
function walkTo(ctx, target, run = false, scratch = false) {
  const m = clampMid(ctx, target);
  const d = m - midOf(ctx);
  if (Math.abs(d) <= (scratch ? 0.5 : 2) || ctx.noWalk) return { walk: 0, arrived: true, ...toMark(ctx, m, 0, scratch) };
  return { walk: Math.sign(d), run, ...toMark(ctx, m, Math.sign(d), scratch) };
}
const atMark = ({ left, wall }) => ({ left, wall });

const timed = (min, max) => (ctx) => {
  ctx.data.until = ctx.t + between(ctx, min, max);
};
const over = (ctx) => ctx.t >= ctx.data.until;
const every = (ctx, key, seconds) => {
  if (ctx.t >= (ctx.data[key] ?? 0)) {
    ctx.data[key] = ctx.t + seconds;
    return true;
  }
  return false;
};
const WALL_CHANCE = 0.15; // a wander that runs to a wall to scratch it
const GROOM_S = 1.5; // one bout of scratching behind the ear
const VISIT_S = 25; // a leg of a visit that hasn't got there by then, and the run across the room, gives up
const STUCK_S = 20; // after giving up it doesn't set off again for this long (the door brings it)
const STROLL = 3 * CAT_W; // the furthest it walks to another window; further, it runs
const SLEEPY_S = 3; // how much longer a sleeping cat lets you look at another window before it gets up
const WAKE_S = 1.2; // the stretch it gets up with
const READY_S = 0.3; // gathered on a ledge before it lets itself down
// Where the cat drops to the window below: the nearest point of the span, a little inside it.
const dropSpot = (ctx, span) => Math.min(Math.max(midOf(ctx), span.x0 + 3), span.x1 - 3);
// Where it climbs to the window above: against the nearer side the span reaches, else the nearer
// end of the span.
function climbSpot(ctx, span) {
  const m = midOf(ctx);
  const sides = [MID, ctx.world.width - MID].filter((x) => x >= span.x0 && x <= span.x1);
  const spots = sides.length ? sides : [span.x0 + 3, span.x1 - 3];
  return spots.reduce((a, b) => (Math.abs(b - m) < Math.abs(a - m) ? b : a));
}
// How hard another window pulls the cat: one waiting for you, else the one you look at, when the
// keeper knows an exit to leave by; 0 for a cat that doesn't walk or has just given up getting there.
// A sleeping cat lets you look a while longer before it gets up for it; a window that waits wakes it
// at once.
function pull(ctx) {
  if (ctx.noWalk || ctx.cued("stuck", STUCK_S)) return 0;
  const h = ctx.s.house;
  if (h?.waitingElsewhere?.side) return 0.92;
  if (!h?.focusedElsewhere?.side) return 0;
  return ctx.s.behavior.name === "sleep" && ctx.cued("looked", SLEEPY_S) ? 0 : 0.85;
}
const typingOrWorking = (ctx) => ctx.snap.typing || ctx.snap.status === "working" || ctx.snap.status === "waiting";

export const BEHAVIORS = [
  {
    name: "sit",
    calm: true,
    score: () => 0.3,
    start: timed(4, 10),
    update: (ctx) => (over(ctx) ? "done" : { pose: "sit" }),
  },
  {
    name: "watch",
    calm: true,
    score: (ctx) =>
      (ctx.snap.typing ? 0.75 : ctx.snap.status === "working" || ctx.snap.streaming ? 0.6 : 0.1) + (ctx.snap.helpers > 0 ? 0.1 : 0),
    start: timed(4, 8),
    update: (ctx) => {
      if (over(ctx)) return "done";
      const typing = ctx.snap.typing;
      if (!typing) return { pose: "look-up" };
      // faces the prompt, eyes on the cursor (room px)
      return { pose: "stand", face: typing.cursor + 2 * UX > midOf(ctx) ? "right" : "left" };
    },
  },
  {
    // sits, scratches behind its ear once, sits again: one bout, never flicking in and out of it
    name: "groom",
    calm: true,
    score: () => 0.15,
    start: (ctx) => {
      timed(4, 6)(ctx);
      ctx.data.from = ctx.t + between(ctx, 1, 2);
    },
    update: (ctx) => (over(ctx) ? "done" : { pose: ctx.t >= ctx.data.from && ctx.t < ctx.data.from + GROOM_S ? "groom" : "sit" }),
  },
  {
    name: "look",
    calm: true,
    score: (ctx) => (ctx.cued("submit", 1) ? 0.7 : 0.2) + (ctx.snap.helpers > 0 ? 0.15 : 0),
    start: (ctx) => {
      timed(2, 4)(ctx);
      ctx.data.up = ctx.cued("submit", 1); // glances up at the chat after a prompt is sent
    },
    update: (ctx) => {
      if (over(ctx)) return "done";
      if (ctx.data.up) return { pose: "look-up" };
      return { pose: "stand", face: Math.floor(ctx.t / 1.2) % 2 ? "left" : "right" };
    },
  },
  {
    name: "loaf",
    calm: true,
    score: (ctx) => 0.15 + (1 - ctx.inner.energy) * 0.4,
    start: timed(6, 15),
    update: (ctx) => (over(ctx) ? "done" : { pose: "loaf" }),
  },
  {
    name: "sleep",
    calm: true,
    score: (ctx) => {
      if (ctx.cued("nap", 5)) return 0.99;
      if (ctx.cued("wake", 5)) return 0;
      if (ctx.inner.energy < 0.25) return 0.9;
      if (ctx.t - ctx.s.idleSince >= 15 * 60) return 0.85;
      return 0;
    },
    start: (ctx) => {
      ctx.data.napped = ctx.cued("nap", 5);
    },
    update: (ctx) => {
      if (ctx.cued("wake", 0.5)) return "done";
      const rested = ctx.inner.energy >= 0.98;
      const busy = typingOrWorking(ctx) && ctx.inner.energy >= 0.25 && !ctx.data.napped;
      if ((rested && !ctx.data.napped) || busy) return "done";
      if (every(ctx, "z", 4)) ctx.effect("z", MID + 3 * UX, -UY, 3.5); // slow: each change is a frame
      return { pose: "sleep" };
    },
  },
  {
    name: "wander",
    score: (ctx) => (ctx.inner.energy > 0.4 ? 0.3 : 0.1),
    start: (ctx) => {
      // now and then it runs to a wall on purpose and scratches it
      const walls = [MID, ctx.world.width - MID].filter((m) => atWall(ctx, m));
      ctx.data.scratch = walls.length > 0 && ctx.random() < WALL_CHANCE;
      ctx.data.target = ctx.data.scratch ? walls[Math.floor(ctx.random() * walls.length)] : between(ctx, MID, ctx.world.width - 1 - MID);
      ctx.data.until = ctx.t + 12;
    },
    update: (ctx) => {
      const go = walkTo(ctx, ctx.data.target, ctx.data.scratch, ctx.data.scratch);
      // at the wall it stays until the scratch is over
      if (go.arrived && ctx.data.scratch && !over(ctx)) {
        if (ctx.data.doneAt === undefined) ctx.data.doneAt = ctx.t + 1.6;
        if (ctx.t < ctx.data.doneAt) return { ...atMark(go) };
      }
      return go.arrived || over(ctx) ? "done" : go;
    },
  },
  {
    name: "pace",
    score: (ctx) => (ctx.snap.status === "working" ? 0.65 : 0),
    start: (ctx) => {
      const m = midOf(ctx);
      const reach = between(ctx, 6 * UX, 14 * UX);
      ctx.data.ends = [clampMid(ctx, m - reach), clampMid(ctx, m + reach)];
      ctx.data.leg = ctx.random() < 0.5 ? 0 : 1;
      timed(8, 15)(ctx);
    },
    update: (ctx) => {
      if (over(ctx)) return "done";
      // at each end it stops and looks back before the next leg
      if (ctx.t < (ctx.data.restUntil ?? 0)) {
        const end = walkTo(ctx, ctx.data.ends[1 - ctx.data.leg]);
        return { ...atMark(end), pose: "stand", face: ctx.data.leg ? "right" : "left" };
      }
      const go = walkTo(ctx, ctx.data.ends[ctx.data.leg]);
      if (go.arrived) {
        ctx.data.leg = 1 - ctx.data.leg;
        ctx.data.restUntil = ctx.t + between(ctx, 1, 2.5);
      }
      return go;
    },
  },
  {
    // spins round after its tail (the text cat, with one picture of it, turns left and right)
    name: "chase-tail",
    score: (ctx) => (ctx.inner.mood > 0.3 && ctx.inner.energy > 0.5 ? 0.15 : 0.02),
    start: timed(1.5, 2.5),
    update: (ctx) => (over(ctx) ? "done" : { pose: "spin", face: Math.floor(ctx.t * 3) % 2 ? "left" : "right" }),
  },
  {
    name: "bat-yarn",
    score: (ctx) => (ctx.s.yarn ? 0.85 : 0),
    start: () => {},
    update: (ctx) => {
      const yarn = ctx.s.yarn;
      if (!yarn) return "done";
      const d = yarn.x - midOf(ctx);
      if (Math.abs(d) <= 2 * UX && Math.abs(yarn.vx) < UX) {
        if (ctx.data.batAt === undefined) ctx.data.batAt = ctx.t + 0.4; // crouch, then bat it along
        if (ctx.t >= ctx.data.batAt) {
          const dir = ctx.random() < 0.7 ? Math.sign(d || 1) : -Math.sign(d || 1);
          yarn.vx = dir * between(ctx, 5 * UX, 10 * UX);
          ctx.data.batAt = undefined;
        }
        return { pose: "crouch", face: d >= 0 ? "right" : "left" };
      }
      return walkTo(ctx, yarn.x, true);
    },
  },
  {
    name: "pounce",
    score: (ctx) => (ctx.cued("bash", 3) ? 0.8 : 0),
    start: (ctx) => {
      ctx.data.leap = ctx.t + 0.6;
      ctx.data.until = ctx.t + 2;
    },
    update: (ctx) => {
      if (ctx.t < ctx.data.leap) return { pose: "crouch" };
      if (!ctx.data.jumped) {
        ctx.data.jumped = true;
        return { walk: ctx.body.facing === "left" ? -1 : 1, jump: UY, pose: "walk2" };
      }
      if (ctx.body.grounded || over(ctx)) return "done";
      return { walk: ctx.body.facing === "left" ? -1 : 1, pose: "walk2" };
    },
  },
  {
    name: "read",
    score: (ctx) => (READS.has(ctx.s.tool?.name) || ctx.cued("read", 3) ? 0.7 : 0),
    start: (ctx) => {
      ctx.data.until = ctx.t + 2;
    },
    update: (ctx) => (READS.has(ctx.s.tool?.name) || !over(ctx) ? { pose: "look-up" } : "done"),
  },
  {
    name: "type",
    score: (ctx) => (WRITES.has(ctx.s.tool?.name) || ctx.cued("write", 3) ? 0.7 : 0),
    start: (ctx) => {
      ctx.data.until = ctx.t + 2;
    },
    update: (ctx) =>
      WRITES.has(ctx.s.tool?.name) || !over(ctx) ? { pose: Math.floor(ctx.t * 2) % 2 ? "type" : "sit" } : "done",
  },
  {
    name: "stretch",
    score: (ctx) => (ctx.cued("turnOk", 3) ? 0.75 : 0),
    start: timed(1.5, 1.5),
    update: (ctx) => (over(ctx) ? "done" : { pose: "stretch" }),
  },
  {
    name: "startle",
    priority: true,
    score: (ctx) => (ctx.cued("error", 1) ? 1 : 0),
    start: (ctx) => {
      ctx.data.until = ctx.t + 1.2;
      ctx.data.hop = true;
    },
    update: (ctx) => {
      if (ctx.cued("error", 0.15)) ctx.data.until = Math.max(ctx.data.until, ctx.t + 1);
      if (over(ctx)) return "done";
      if (every(ctx, "bang", 1)) ctx.effect("!", MID, -UY, 1);
      const jump = ctx.data.hop ? UY : 0;
      ctx.data.hop = false;
      return { pose: "startled", jump };
    },
  },
  {
    name: "attend",
    priority: true,
    score: (ctx) => (ctx.snap.status === "waiting" ? 0.95 : 0),
    start: () => {},
    update: (ctx) => {
      if (ctx.snap.status !== "waiting") return "done";
      if (every(ctx, "ask", 1)) ctx.effect("?", MID, -UY, 1.2);
      const go = walkTo(ctx, ctx.promptX, ctx.inner.bond > 0.5);
      return go.arrived ? { ...atMark(go), pose: "look-up", face: ctx.promptX >= midOf(ctx) ? "right" : "left" } : go;
    },
  },
  {
    name: "purr",
    priority: true,
    score: (ctx) => (ctx.cued("pet", 2) || ctx.cued("treat", 2) ? 1 : 0),
    start: () => {},
    update: (ctx) => {
      const last = Math.max(ctx.s.cues.pet ?? -Infinity, ctx.s.cues.treat ?? -Infinity);
      if (ctx.t - last > 3) return "done";
      if (every(ctx, "heart", 0.9)) ctx.effect("♥", Math.floor(between(ctx, UX, CAT_W - UX)), -UY, 1.5);
      if (every(ctx, "note", 1.2)) ctx.effect("♪", CAT_W, 0, 1);
      // several pets in a row: it rolls over
      const recent = ctx.s.petTimes.filter((p) => ctx.t - p <= 10).length;
      return { pose: recent >= 3 ? "roll" : "sit" };
    },
  },
  {
    name: "chase-spot",
    priority: true,
    score: (ctx) => (ctx.cued("spot", 1) && ctx.s.spot ? 0.9 : 0),
    start: (ctx) => {
      ctx.data.go = ctx.t + 0.5; // crouch and wiggle first
      ctx.data.until = ctx.t + 6;
    },
    update: (ctx) => {
      const spot = ctx.s.spot;
      if (!spot || over(ctx)) return "done";
      if (ctx.t < ctx.data.go) return { pose: "crouch", face: spot.x >= midOf(ctx) ? "right" : "left" };
      const go = walkTo(ctx, spot.x, true);
      if (!go.arrived) return go;
      if (!ctx.data.jumped && !ctx.noWalk) {
        ctx.data.jumped = true;
        const up = ctx.body.y - spot.y;
        return { pose: "walk2", jump: Math.min(6 * UY, Math.max(UY, up + 0.5 * UY)) };
      }
      if (ctx.body.grounded) {
        ctx.s.spot = null;
        return "done";
      }
      return { pose: "walk2" };
    },
  },
  {
    name: "greet",
    priority: true,
    score: (ctx) => (ctx.cued("greet", 2) ? 0.9 : 0),
    start: (ctx) => {
      ctx.data.until = ctx.t + 8;
      if (ctx.s.meow) ctx.effect("♪", MID, -UY, 1.5);
    },
    update: (ctx) => {
      if (over(ctx)) return "done";
      const go = walkTo(ctx, ctx.promptX, ctx.inner.bond > 0.5);
      if (!go.arrived) return go;
      if (ctx.data.stretchUntil === undefined) ctx.data.stretchUntil = ctx.t + 1;
      return ctx.t < ctx.data.stretchUntil ? { ...atMark(go), pose: "stretch" } : "done";
    },
  },
  {
    // another window pulls it: one waiting for you, else the one you look at (the keeper says so
    // once you have looked at it a moment). Either cuts in on whatever it was doing; asleep, it
    // lets you look a few seconds more, then gets up with a stretch. The keeper names the exit to
    // leave by, the first of the way when the window is further than the next one: it walks off
    // that side (the keeper hands it over there; where the neighbour stands too high to hop to,
    // the body claws up the side and leaps across), or to the window below drops
    // through the floor over the span they share, or to the window above climbs out the top: up a
    // side when the span reaches one, else up the middle of the span. A short way it walks, unless
    // the window waits or the bond is high; a long one it runs.
    name: "visit",
    priority: true,
    score: pull,
    start: (ctx) => {
      // woken by your look (not by a window that waits): it stretches before it goes
      ctx.data.woke = ctx.s.ended.sleep === ctx.t && !ctx.s.house?.waitingElsewhere?.side;
    },
    update: (ctx) => {
      const h = ctx.s.house;
      const to = h?.waitingElsewhere?.side ? h.waitingElsewhere : h?.focusedElsewhere;
      if (ctx.body.through && !ctx.body.grounded) return {}; // on its way through a floor, a top or a ledge, or over a side
      const side = to?.side;
      if (!side || ctx.noWalk) return "done";
      if (ctx.data.woke) {
        if (ctx.data.stretched === undefined) ctx.data.stretched = ctx.t + WAKE_S;
        if (ctx.t < ctx.data.stretched) return { pose: "stretch" };
      }
      // each leg of the way has its own time
      const leg = `${side}:${to.hops ?? 1}:${to.down ? "down" : ""}`;
      const fresh = ctx.data.leg !== leg;
      if (fresh) {
        ctx.data.leg = leg;
        ctx.data.until = ctx.t + VISIT_S + ctx.world.width / RUN;
      }
      if (over(ctx)) {
        ctx.s.cues.stuck = ctx.t;
        return "done";
      }
      if (to.down) {
        // up on a ledge no exit leads on from: gathered a moment, then down through it, ledge by
        // ledge, to where the way starts
        if (ctx.data.ledge !== ctx.body.y) Object.assign(ctx.data, { ledge: ctx.body.y, ready: ctx.t + READY_S });
        return ctx.t < ctx.data.ready ? { pose: "crouch" } : { down: true, pose: "crouch" };
      }
      const span = ctx.world.exits?.[side];
      if (!span) return "done";
      const sideways = side === "left" || side === "right";
      const mark = sideways ? (side === "right" ? ctx.world.width : 0) : side === "down" ? dropSpot(ctx, span) : climbSpot(ctx, span);
      // and its own pace
      if (fresh) ctx.data.run = Boolean(h?.waitingElsewhere?.side) || ctx.inner.bond > 0.5 || Math.abs(mark - midOf(ctx)) > STROLL;
      if (sideways) return { walk: side === "right" ? 1 : -1, run: ctx.data.run, out: true };
      const go = walkTo(ctx, mark, ctx.data.run);
      if (!go.arrived) return go;
      // at the mark, give or take: the last step into the span, when it came at it from outside
      const m = midOf(ctx);
      if (m < span.x0 || m > span.x1) return { walk: m < span.x0 ? 1 : -1 };
      return side === "down" ? { drop: true, pose: "crouch" } : { climb: true };
    },
  },
  {
    // just came in from another window: it walks in from that side, at the pace it came at, or
    // lets its fall through the top or its climb through the floor end. Not on its way through to
    // a window further on: the visit goes on.
    name: "arrive",
    priority: true,
    score: (ctx) => (ctx.cued("arrive", 1) && !pull(ctx) ? 0.97 : 0),
    start: (ctx) => {
      ctx.data.side = ctx.s.arriveSide;
      ctx.data.run = Math.abs(ctx.body.vx) > WALK + 1;
      ctx.data.until = ctx.t + 4;
    },
    update: (ctx) => {
      if (ctx.data.side === "above" || ctx.data.side === "below") return ctx.body.grounded || over(ctx) ? "done" : {};
      const x = ctx.body.x;
      const inside = ctx.data.side === "right" ? x <= ctx.world.width - CAT_W - 6 * UX : x >= 6 * UX;
      if (inside || over(ctx) || ctx.noWalk) return "done";
      return { walk: ctx.data.side === "right" ? -1 : 1, run: ctx.data.run };
    },
  },
];

export const BEHAVIOR_BY_NAME = Object.fromEntries(BEHAVIORS.map((b) => [b.name, b]));
