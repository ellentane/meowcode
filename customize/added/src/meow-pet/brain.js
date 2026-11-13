// The cat's brain: step(state, dt, senses, random) -> { state, render, behavior }. Pure: no React,
// no I/O, no clock of its own; the runtime passes the time that went by, the senses and a seeded
// random source, so the same inputs give the same cat.
//
// Each step applies the moments the senses drained (mood, cues), lets the running behavior turn
// into an intent, turns that into a ground speed and a neko frame with the gait, moves the body and
// returns `render` for the views: { x, y, name, edits, rise, pose, facing, effects, props, dust },
// in the room's pixels, y the foot line, an effect's dx/dy from the cat's top-left. Choosing:
// every allowed behavior scores itself, plus 0.15 of randomness, less a penalty when it ran in the
// last minute or so; the best one holds at least 3 s, except that a priority reaction scoring over
// 0.8 cuts in. Adaptive mode allows only calm behaviors while you type or a reply streams; calm
// mode only calm ones (and never walks); lively everything.
// Reduced motion keeps every behavior but never walks or jumps. A cat that walks follows you: the
// keeper tells it which exit leads to the window you look at (or one waiting for you), and the
// visit cuts in on whatever it was doing.
//
// A step over 0.25 s is split; one over 60 s is time away: elapse() as sleep, then a fresh start.

import { stepBody, clampIntoWorld, platformBelow, CAT_W, CAT_H, UX, UY, MAX_STEP } from "./body.js";
import { newGait, stepGait } from "./gait.js";
import { poseFrame } from "./neko.js";
import { applyMoment, elapse } from "./mood.js";
import { BEHAVIORS, BEHAVIOR_BY_NAME } from "./behaviors.js";

export { BEHAVIORS };

const HOLD_S = 3;
const THINK_S = 1;
const AWAY_S = 60;
const RANDOM_WEIGHT = 0.15;
const RECENT_PENALTY = 0.4;
const RECENT_DECAY_S = 20;
const LIVELY_BONUS = 0.15;
const STAY_BONUS = 0.2;
const KEEP = 0.45; // what the running behavior scores at least when the brain thinks again: it ends itself
const YARN_S = 20;
const PRIORITY_OVER = 0.8;
const DUST_S = 0.2;
const MID = CAT_W / 2;
// climbing: the neko clawing the side it is at, or running up where no side is (its own frames,
// one or the other every CLAW_PX climbed)
const CLIMB_FRAMES = { left: ["wallW1", "wallW2"], right: ["wallE1", "wallE2"], up: ["N1", "N2"] };
const CLAW_PX = 12;

// mulberry32
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// the body without its way through a floor, a top or a side (a trip that was cut short)
function offTheWay(body) {
  const { through, climb, under, entering, ...rest } = body;
  return rest;
}

export function createBrain({ inner, world, seed = 1, now = Date.now() }) {
  const x = Math.max(0, Math.floor(world.width / 2 - CAT_W / 2));
  return {
    seed,
    inner,
    world,
    body: { x, y: Math.max(CAT_H, world.height), vx: 0, vy: 0, facing: "right", grounded: true },
    gait: newGait(),
    stride: null, // the gait's last frame: { name, rise }, name null when the pose decides
    dust: [],
    t: 0,
    clock: now,
    behavior: { name: "sit", since: 0, data: { until: HOLD_S } },
    nextThink: HOLD_S,
    ended: {},
    cues: {},
    effects: [],
    tool: null,
    yarn: null,
    spot: null,
    held: null,
    house: null,
    arriveSide: null,
    meow: false,
    petTimes: [],
    idleSince: 0,
    pose: "sit",
  };
}

// The cat comes in from another window. By its `side` ("left" | "right"; null: at the left): at
// that side, facing inward, its feet on line y (it drops to a ledge if that is mid-air), on the
// floor with no y. By `way`, from a window right above or below, over x (this room's px): "above"
// falls in through the top, "below" climbs in through the floor, as after a drop or a climb. A cat
// that doesn't walk (`still`) stands where it comes in, whole inside the room: on the floor for a
// `way`.
export function enter(state, { side = null, y = null, way = null, x = null, still = false } = {}) {
  const world = state.world;
  const floor = Math.max(CAT_H, world.height);
  const started = { ...state, gait: newGait(), stride: null, dust: [], cues: { ...state.cues, arrive: state.t }, held: null };
  if (way === "above" || way === "below") {
    const at = Math.min(Math.max(Number.isFinite(x) ? x : 0, 0), Math.max(0, world.width - CAT_W));
    const facing = state.body.facing;
    const body = still
      ? { x: at, y: floor, vx: 0, vy: 0, facing, grounded: true }
      : way === "above"
        ? { x: at, y: 0, vx: 0, vy: 0, facing, grounded: false, through: "from-above" }
        : { x: at, y: floor + CAT_H, vx: 0, vy: 0, facing, grounded: false, through: "from-below", climb: "up" };
    return { ...started, body, arriveSide: way };
  }
  const from = side ?? "left";
  // part way out of an open side, to walk in from it
  const at = from === "left" ? (world.exits?.left && !still ? -MID + 1 : 0) : world.exits?.right && !still ? world.width - MID - 1 : Math.max(0, world.width - CAT_W);
  const foot = Number.isFinite(y) ? Math.min(Math.max(y, CAT_H), floor) : floor;
  const body = { x: at, y: foot, vx: 0, vy: 0, facing: from === "left" ? "right" : "left", grounded: foot >= floor || platformBelow(world, at, foot)?.y === foot };
  return { ...started, body, arriveSide: from };
}

// It came into this room through its `side` ("left" | "right"), walking: it goes on a little way in.
export const cameIn = (state, side) => ({ ...state, cues: { ...state.cues, arrive: state.t }, arriveSide: side });

// The world changed. `same`: it is still the room the cat was in (its frame was drawn anew), so a
// cat standing on the floor stays on it wherever the floor went: the prompt box under it grows and
// shrinks, and it neither jumps up to the floor nor falls after it.
export function setWorld(state, world, { same = false } = {}) {
  const floor = (w) => Math.max(CAT_H, w.height);
  const rides = same && state.body.grounded && state.body.y === floor(state.world);
  const body = clampIntoWorld(rides ? { ...state.body, y: floor(world) } : state.body, world);
  const yarn = state.yarn && { ...state.yarn, x: Math.min(Math.max(state.yarn.x, 0), Math.max(0, world.width - 1)) };
  return { ...state, world, body, yarn };
}

function allowed(b, mode, snap) {
  if (b.calm || b.priority) return true;
  if (mode === "calm") return false;
  if (mode === "lively") return true;
  return !snap.typing && !snap.streaming;
}

function hear(s, m) {
  const t = s.t;
  switch (m.type) {
    case "tool":
      if (m.phase === "start") {
        s.tool = { name: m.name, since: t };
        if (m.name === "Bash") s.cues.bash = t;
        if (/^(Read|Grep|Glob|WebFetch|WebSearch)$/.test(m.name)) s.cues.read = t;
        if (/^(Edit|Write|NotebookEdit|MultiEdit)$/.test(m.name)) s.cues.write = t;
      } else {
        if (s.tool?.name === m.name) s.tool = null;
        if (m.ok === false) s.cues.error = t;
      }
      break;
    case "turn":
      s.tool = null;
      if (m.outcome === "ok") s.cues.turnOk = t;
      else if (m.outcome === "error") s.cues.error = t;
      break;
    case "submit":
      s.cues.submit = t;
      if (m.named || m.meow) {
        s.cues.greet = t;
        s.meow = Boolean(m.meow);
      }
      break;
    case "house":
      // where the other windows are and what they want: { waitingElsewhere, focusedElsewhere },
      // each { id, side, hops, down } (the keeper's houseMoment); `looked`: since when you look
      // at that other window
      if (m.focusedElsewhere?.id && m.focusedElsewhere.id !== s.house?.focusedElsewhere?.id) s.cues.looked = t;
      s.house = { waitingElsewhere: m.waitingElsewhere ?? null, focusedElsewhere: m.focusedElsewhere ?? null };
      break;
    case "returned":
      s.cues.greet = t;
      s.meow = false;
      break;
    case "interact":
      if (m.action === "pet") {
        s.cues.pet = t;
        s.petTimes = [...s.petTimes.filter((p) => t - p <= 10), t];
      } else if (m.action === "treat") s.cues.treat = t;
      else if (m.action === "play") {
        s.cues.play = t;
        const ahead = s.body.facing === "left" ? -6 * UX : CAT_W + 6 * UX;
        const x = Math.min(Math.max(s.body.x + ahead, 0), Math.max(0, s.world.width - 1));
        s.yarn = { x, y: s.body.y, vx: 0, until: t + YARN_S };
      } else if (m.action === "nap") s.cues.nap = t;
      else if (m.action === "wake") s.cues.wake = t;
      else if (m.action === "spot" && Number.isFinite(m.x)) {
        s.cues.spot = t;
        s.spot = { x: m.x, y: Number.isFinite(m.y) ? m.y : s.body.y };
      } else if (m.action === "come") {
        s.cues.greet = t;
        s.meow = false;
      } else if (m.action === "hold" && Number.isFinite(m.x) && Number.isFinite(m.y)) {
        s.held = { x: m.x, y: m.y }; // picked up with the mouse: it hangs from the pointer
      } else if (m.action === "drop") {
        s.held = null;
      } else if (m.action === "bat" && s.yarn) {
        const away = Math.sign(s.yarn.x - (s.body.x + MID)) || 1;
        s.yarn = { ...s.yarn, vx: away * 8 * UX, until: Math.max(s.yarn.until, t + 10) };
        s.cues.play = t;
      }
      break;
  }
}

function makeCtx(s, dt, snap, mode, reducedMotion, random) {
  const promptX = Number.isFinite(s.world.prompt?.x) ? s.world.prompt.x : s.world.width / 2;
  return {
    t: s.t,
    dt,
    random,
    snap,
    mode,
    inner: s.inner,
    body: s.body,
    world: s.world,
    s,
    data: s.behavior.data,
    noWalk: reducedMotion || mode === "calm",
    promptX,
    cued: (name, seconds) => s.cues[name] !== undefined && s.t - s.cues[name] <= seconds,
    effect: (glyph, dx, dy, ttl) => {
      s.effects = [...s.effects, { glyph, dx, dy, ttl }];
    },
  };
}

function score(b, ctx, current) {
  let v = b.score(ctx);
  if (b.name === current) v = Math.max(v, KEEP) + STAY_BONUS;
  else if (!(v > 0)) return -Infinity;
  else v -= RECENT_PENALTY * Math.exp(-(ctx.t - (ctx.s.ended[b.name] ?? -Infinity)) / RECENT_DECAY_S);
  if (ctx.mode === "lively" && !b.calm) v += LIVELY_BONUS;
  return v + RANDOM_WEIGHT * ctx.random();
}

function begin(s, name, ctx) {
  s.ended = { ...s.ended, [s.behavior.name]: s.t };
  s.behavior = { name, since: s.t, data: {} };
  ctx.data = s.behavior.data;
  BEHAVIOR_BY_NAME[name].start(ctx);
  s.nextThink = s.t + HOLD_S;
}

// The best allowed behavior; `current` (if any) competes with its stay bonus.
function choose(ctx, mode, snap, current) {
  let best = "sit";
  let bestScore = -Infinity;
  for (const b of BEHAVIORS) {
    if (!allowed(b, mode, snap)) continue;
    const v = score(b, ctx, current);
    if (v > bestScore) {
      best = b.name;
      bestScore = v;
    }
  }
  return best;
}

// A priority reaction that should cut in now, or null.
function interrupt(ctx, current) {
  const cur = BEHAVIOR_BY_NAME[current];
  const curScore = cur?.priority ? cur.score(ctx) : -Infinity;
  let best = null;
  let bestScore = PRIORITY_OVER;
  for (const b of BEHAVIORS) {
    if (!b.priority || b.name === current) continue;
    const v = b.score(ctx);
    if (v > bestScore && v > curScore) {
      best = b.name;
      bestScore = v;
    }
  }
  return best;
}

function tick(s, dt, senses, moments, random) {
  const { snapshot: snap, mode = "adaptive", reducedMotion = false } = senses;
  s.t += dt;
  s.clock += dt * 1000;
  for (const m of moments) {
    if (!m || typeof m !== "object") continue;
    s.inner = applyMoment(s.inner, m, s.clock);
    hear(s, m);
  }
  if (snap.status !== "idle" || snap.typing || moments.length) s.idleSince = s.t;
  s.inner = elapse(s.inner, dt, { asleep: s.behavior.name === "sleep", active: snap.status === "working" });

  if (s.held) {
    // hanging from the pointer by the scruff: its middle under the pointer, the pointer on its face
    // row; picked up, it is no longer on its way through a floor or a top
    const x = s.held.x - MID;
    s.body = clampIntoWorld({ ...offTheWay(s.body), x, y: s.held.y + UY, vx: 0, vy: 0, grounded: false }, s.world);
    s.body.grounded = false;
    s.gait = newGait();
    s.stride = null;
    s.pose = "startled"; // wide-eyed, not yawning
    s.effects = s.effects.map((e) => ({ ...e, ttl: e.ttl - dt })).filter((e) => e.ttl > 0);
    s.dust = settle(s.dust, dt);
    return;
  }
  const ctx = makeCtx(s, dt, snap, mode, reducedMotion, random);
  const current = s.behavior.name;
  const cut = interrupt(ctx, current);
  if (cut) begin(s, cut, ctx);
  else if (!allowed(BEHAVIOR_BY_NAME[current], mode, snap)) begin(s, choose(ctx, mode, snap, null), ctx);
  else if (s.t >= s.nextThink) {
    const next = choose(ctx, mode, snap, current);
    if (next !== current) begin(s, next, ctx);
    else s.nextThink = s.t + THINK_S;
  }

  let intent = BEHAVIOR_BY_NAME[s.behavior.name].update(ctx, dt);
  if (intent === "done") {
    s.ended = { ...s.ended, [s.behavior.name]: s.t }; // so it pays the recent penalty below
    begin(s, choose(ctx, mode, snap, null), ctx);
    intent = BEHAVIOR_BY_NAME[s.behavior.name].update(ctx, dt);
    if (intent === "done") intent = { pose: "sit" };
  }
  const move = ctx.noWalk
    ? { walk: 0, run: false, jump: 0 }
    : { walk: intent.walk ?? 0, run: Boolean(intent.run), jump: intent.jump ?? 0, drop: Boolean(intent.drop), climb: Boolean(intent.climb), down: Boolean(intent.down), out: Boolean(intent.out) };
  const left = ctx.noWalk || !Number.isFinite(intent.left) ? null : intent.left;
  let b = s.body;
  if (b.entering) {
    // just in from the room next door, part of it still past the side: whatever it is up to, it
    // comes all the way in first (a cat that doesn't walk is put inside)
    if (ctx.noWalk) {
      const { entering, ...inside } = b;
      b = inside;
    } else if (!move.walk) move.walk = b.x < 0 ? 1 : -1;
  }
  const gait = stepGait(s.gait, dt, { ...move, left, wall: Boolean(intent.wall), grounded: b.grounded, vy: b.vy, vx: b.vx, x: b.x });
  s.gait = gait.g;
  s.stride = { name: gait.name, rise: gait.rise };
  s.dust = [...settle(s.dust, dt), ...gait.dust.map((d) => ({ x: d.x, y: b.y + d.y, vx: d.vx, ttl: DUST_S }))];
  // a jump takes off at the intent's own pace; otherwise the gait sets the ground speed
  s.body = stepBody(b, dt, s.world, move.jump > 0 || gait.vx === null ? move : { ...move, vx: gait.vx });
  if (!move.walk && intent.face) s.body = { ...s.body, facing: intent.face };
  // climbing, or this step up on the floor (or let go): the climb's frame, not a moment of a jump's
  const claws = s.body.climb ?? b.climb;
  if (claws) {
    const frames = CLIMB_FRAMES[claws] ?? CLIMB_FRAMES.up;
    s.stride = { name: frames[Math.floor(s.body.y / CLAW_PX) & 1], rise: 0 };
  }

  if (s.yarn) {
    const y = { ...s.yarn };
    y.x += y.vx * dt;
    y.vx *= Math.pow(0.3, dt); // rolls to a stop
    if (Math.abs(y.vx) < 0.3 * UX) y.vx = 0;
    const max = Math.max(0, s.world.width - 1);
    if (y.x < 0 || y.x > max) {
      y.x = Math.min(Math.max(y.x, 0), max);
      y.vx = -y.vx * 0.5;
    }
    s.yarn = s.t >= y.until ? null : y;
  }
  s.effects = s.effects.map((e) => ({ ...e, ttl: e.ttl - dt })).filter((e) => e.ttl > 0);

  let pose = intent.pose;
  if (!s.body.grounded) pose = pose === "startled" ? pose : "walk2";
  else if (!pose) pose = Math.abs(s.body.vx) > 0.1 ? (Math.floor(s.body.x / UX) % 2 ? "walk1" : "walk2") : "stand";
  s.pose = pose;
}

// dust drifts with its own speed and is gone after DUST_S
const settle = (dust, dt) => dust.map((d) => ({ ...d, x: d.x + d.vx * dt, ttl: d.ttl - dt })).filter((d) => d.ttl > 0);

function render(s) {
  // the gait's frame, except that a startled cat keeps its startled look in the air
  const named = s.stride?.name && s.pose !== "startled";
  const { name, edits, rise } = named ? { name: s.stride.name, edits: {}, rise: s.stride.rise } : poseFrame(s.pose, { facing: s.body.facing, t: s.t, energy: s.inner.energy });
  return {
    x: Math.round(s.body.x),
    y: Math.round(s.body.y),
    name,
    edits,
    rise,
    pose: s.pose,
    facing: s.body.facing,
    effects: s.effects.map(({ glyph, dx, dy, ttl }) => ({ glyph, dx, dy, ttl })),
    props: s.yarn ? [{ kind: "yarn", x: Math.round(s.yarn.x), y: Math.round(s.yarn.y) }] : [],
    dust: s.dust.map(({ x, y, vx }) => ({ x: Math.round(x), y: Math.round(y), vx })),
  };
}

// senses: { snapshot, moments, mode, reducedMotion }
export function step(state, dt, senses, random) {
  const s = { ...state, behavior: { ...state.behavior, data: { ...state.behavior.data } }, cues: { ...state.cues } };
  if (s.yarn) s.yarn = { ...s.yarn }; // behaviors bat it in place
  const moments = senses.moments ?? [];
  dt = Number.isFinite(dt) && dt > 0 ? dt : 0;
  if (dt > AWAY_S) {
    // time away: the cat slept through it
    s.inner = elapse(s.inner, dt, { asleep: true, active: false });
    s.t += dt;
    s.clock += dt * 1000;
    s.body = clampIntoWorld({ ...offTheWay(s.body), vx: 0, vy: 0 }, s.world); // any climb or drop is long over
    s.effects = [];
    s.gait = newGait();
    s.stride = null;
    s.dust = [];
    s.yarn = null;
    s.spot = null;
    s.tool = null;
    s.idleSince = s.t;
    const name = s.inner.energy < 0.25 ? "sleep" : "sit";
    begin(s, name, makeCtx(s, 0, senses.snapshot, senses.mode, senses.reducedMotion, random));
    tick(s, 0, senses, moments, random);
  } else {
    let left = dt;
    let first = true;
    do {
      const d = Math.min(left, MAX_STEP);
      tick(s, d, senses, first ? moments : [], random);
      first = false;
      left -= d;
    } while (left > 1e-9);
  }
  return { state: s, render: render(s), behavior: s.behavior.name };
}
