// The cat's brain (meow-pet/brain.js, behaviors.js): scripted scenarios run at 10 Hz with a
// seeded random source, asserting what the cat spent its time doing. Imports the generated tree
// (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/brain.js`);
const suite = present ? describe : describe.skip;
const { rng, createBrain, step, setWorld, enter, cameIn, BEHAVIORS } = present ? await import(`${SRC}/meow-pet/brain.js`) : {};
const { newInner } = present ? await import(`${SRC}/meow-pet/mood.js`) : {};
const { FRAMES } = present ? await import(`${SRC}/meow-pet/neko.js`) : {};

const floor = { width: 560, height: 84, platforms: [{ x0: 0, x1: 559, y: 84 }], props: [] };
const SNAP = { status: "idle", blockedOn: null, streaming: false, typing: null, focused: true, away: false, helpers: 0 };

// Runs the brain for `seconds` at 10 Hz. `moments` is [{ at: seconds, moment }]. Returns one entry per frame.
function run(snapshot, seconds, { mode = "adaptive", moments = [], reducedMotion = false, seed = 1, inner, world = floor } = {}) {
  const random = rng(seed);
  let state = createBrain({ inner: inner ?? newInner(0), world, seed, now: 0 });
  const frames = [];
  const queue = [...moments];
  for (let i = 1; i <= seconds * 10; i++) {
    const t = i / 10;
    const due = [];
    while (queue.length && queue[0].at <= t + 1e-9) due.push(queue.shift().moment);
    const out = step(state, 0.1, { snapshot: { ...SNAP, ...snapshot }, moments: due, mode, reducedMotion }, random);
    state = out.state;
    frames.push({ t, behavior: out.behavior, render: out.render, inner: state.inner });
  }
  return frames;
}
const mostly = (frames) => {
  const n = {};
  for (const f of frames) n[f.behavior] = (n[f.behavior] ?? 0) + 1;
  return Object.entries(n).sort((a, b) => b[1] - a[1])[0][0];
};
const behaviorsDuring = (frames) => new Set(frames.map((f) => f.behavior));
const xs = (frames) => frames.map((f) => f.render.x);
const trace = (seed) => run({ status: "working" }, 60, { seed: 7 }).map((f) => `${f.behavior}@${f.render.x},${f.render.y}:${f.render.pose}`);

suite("the brain", () => {
  test("model working for 30 s: paces or watches", () => expect(mostly(run({ status: "working" }, 30))).toMatch(/^(pace|watch)$/));
  test("while you type only calm behaviors run", () => {
    const seen = behaviorsDuring(run({ status: "idle", typing: { length: 12, cursor: 84 } }, 60));
    for (const b of seen) expect(BEHAVIORS.find((x) => x.name === b).calm).toBe(true);
  });
  test("three tool errors: it startles and mood drops", () => {
    const err = { type: "tool", phase: "end", name: "Bash", ok: false };
    const frames = run({ status: "working" }, 6, { moments: [1, 2, 3].map((at) => ({ at, moment: err })) });
    const first = frames.find((f) => f.behavior === "startle");
    expect(first).toBeDefined();
    expect(first.t).toBeLessThanOrEqual(1.2 + 1e-9);
    expect(first.render.effects.some((e) => e.glyph === "!")).toBe(true);
    expect(frames.at(-1).inner.mood).toBeLessThan(0.2);
  });
  test("waiting for permission: it goes to the prompt and shows ?", () => {
    const world = { ...floor, prompt: { x: 420 } };
    const frames = run({ status: "waiting", blockedOn: "permission" }, 10, { world });
    const last = frames.at(-1);
    expect(last.behavior).toBe("attend");
    expect(last.render.effects.some((e) => e.glyph === "?")).toBe(true);
    expect(Math.abs(last.render.x + 32 - 420)).toBeLessThanOrEqual(42);
  });
  test("a Bash command starting makes it pounce", () => {
    const frames = run({ status: "working" }, 8, { moments: [{ at: 4, moment: { type: "tool", phase: "start", name: "Bash" } }] });
    expect(behaviorsDuring(frames.filter((f) => f.t >= 4)).has("pounce")).toBe(true);
  });
  test("being petted makes it purr with hearts and lifts its mood", () => {
    const frames = run({}, 4, { moments: [{ at: 1, moment: { type: "interact", action: "pet" } }] });
    const purring = frames.filter((f) => f.behavior === "purr");
    expect(purring.length).toBeGreaterThan(0);
    expect(purring.some((f) => f.render.effects.some((e) => e.glyph === "♥"))).toBe(true);
    expect(frames.at(-1).inner.mood).toBeGreaterThan(0.2);
  });
  test("its name in a prompt makes it come over", () => {
    const frames = run({}, 4, { moments: [{ at: 1, moment: { type: "submit", meow: false, named: "mochi" } }] });
    expect(behaviorsDuring(frames.filter((f) => f.t >= 1 && f.t <= 2)).has("greet")).toBe(true);
  });
  test("/cat play drops the yarn and it chases it", () => {
    const frames = run({}, 10, { moments: [{ at: 1, moment: { type: "interact", action: "play" } }] });
    expect(behaviorsDuring(frames).has("bat-yarn")).toBe(true);
    expect(frames.some((f) => f.render.props?.some((p) => p.kind === "yarn"))).toBe(true);
  });
  test("/cat nap sends it to sleep with z z", () => {
    const frames = run({}, 6, { moments: [{ at: 1, moment: { type: "interact", action: "nap" } }] });
    expect(frames.at(-1).behavior).toBe("sleep");
    expect(frames.at(-1).render.pose).toBe("sleep");
  });
  test("pacing stops at each end before turning back", () => {
    const frames = run({ status: "working" }, 60);
    const pacing = frames.filter((f) => f.behavior === "pace");
    expect(pacing.length).toBeGreaterThan(50);
    // a stop: a second or more in one place, in the middle of pacing
    let streak = 1, stops = 0;
    for (let i = 1; i < pacing.length; i++) {
      streak = pacing[i].render.x === pacing[i - 1].render.x && pacing[i].t - pacing[i - 1].t < 0.15 ? streak + 1 : 1;
      if (streak === 10) stops++;
    }
    expect(stops).toBeGreaterThan(0);
  });
  test("picked up it follows the pointer; dropped it falls and lands", () => {
    const world = { width: 560, height: 420, platforms: [{ x0: 0, x1: 559, y: 420 }, { x0: 210, x1: 420, y: 168 }], props: [] };
    const frames = run({}, 4, { world, moments: [
      { at: 1, moment: { type: "interact", action: "hold", x: 308, y: 63 } },
      { at: 1.5, moment: { type: "interact", action: "hold", x: 322, y: 84 } },
      { at: 2, moment: { type: "interact", action: "drop", x: 322, y: 84 } },
    ] });
    const held = frames.find((f) => f.t >= 1.6 && f.t < 2);
    expect(held.render.x + 32).toBe(322);
    expect(held.render.y).toBe(105);
    // wide-eyed in the hand, not yawning
    expect(held.render).toMatchObject({ pose: "startled", name: "alert" });
    expect(frames.at(-1).render).toMatchObject({ y: 168 });
  });
  test("a click on the yarn sends it rolling", () => {
    const frames = run({}, 3, { moments: [
      { at: 0.5, moment: { type: "interact", action: "play" } },
      { at: 2, moment: { type: "interact", action: "bat" } },
    ] });
    const x = (t) => frames.find((f) => Math.abs(f.t - t) < 0.05).render.props[0].x;
    expect(Math.abs(x(2.5) - x(2))).toBeGreaterThan(7);
  });
  test("a window waiting next door pulls it to that edge", () => {
    const world = { ...floor, exits: { left: null, right: { land: 84 } } };
    const frames = run({}, 15, { world, moments: [{ at: 1, moment: { type: "house", waitingElsewhere: { id: "b", side: "right" }, focusedElsewhere: null } }] });
    expect(behaviorsDuring(frames).has("visit")).toBe(true);
    expect(frames.some((f) => f.render.x > 560 - 64)).toBe(true);
  });
  // the room the cat is in, tall, with a window below or above it over part of it
  const tall = { width: 560, height: 400, platforms: [{ x0: 0, x1: 559, y: 400 }], props: [] };
  const wants = (side) => [{ at: 1, moment: { type: "house", waitingElsewhere: { id: "b", side }, focusedElsewhere: null } }];
  test("a window waiting below pulls it over the span they share and it drops through the floor", () => {
    const world = { ...tall, exits: { left: null, right: null, up: null, down: { x0: 400, x1: 500 } } };
    const frames = run({}, 20, { world, moments: wants("down") });
    expect(behaviorsDuring(frames).has("visit")).toBe(true);
    const out = frames.find((f) => f.render.y - 32 >= 400);
    expect(out).toBeDefined();
    expect(out.render.x + 32).toBeGreaterThanOrEqual(400);
    expect(out.render.x + 32).toBeLessThanOrEqual(500);
  });
  test("a window waiting above: it goes to the side the span reaches and claws up it", () => {
    const world = { ...tall, exits: { left: null, right: null, up: { x0: 32, x1: 300 }, down: null } };
    const frames = run({}, 30, { world, moments: wants("up") });
    const climbing = frames.filter((f) => /^wall/.test(f.render.name));
    expect(climbing.length).toBeGreaterThan(10);
    expect(new Set(climbing.map((f) => f.render.name))).toEqual(new Set(["wallW1", "wallW2"]));
    expect(climbing.every((f) => f.render.x === 0)).toBe(true);
    // steadily up, and out of the top
    const ys = climbing.map((f) => f.render.y);
    expect(ys.every((y, i) => i === 0 || y <= ys[i - 1])).toBe(true);
    expect(Math.min(...ys)).toBeLessThanOrEqual(32);
    expect(FRAMES).toContain("wallW1");
  });
  test("a span away from both sides: it runs up the middle", () => {
    const world = { ...tall, exits: { left: null, right: null, up: { x0: 200, x1: 300 }, down: null } };
    const frames = run({}, 30, { world, moments: wants("up") });
    const names = new Set(frames.filter((f) => f.render.y < 400 - 40).map((f) => f.render.name));
    expect(names.has("N1") || names.has("N2")).toBe(true);
  });
  test("with reduced motion it neither drops nor climbs", () => {
    const world = { ...tall, exits: { left: null, right: null, up: { x0: 32, x1: 528 }, down: { x0: 32, x1: 528 } } };
    for (const side of ["up", "down"]) {
      const frames = run({}, 15, { world, moments: wants(side), reducedMotion: true });
      expect(frames.every((f) => f.render.y === 400)).toBe(true);
    }
  });
  // Review of the climbing branch: a climb is never left hanging
  const climbing = () => {
    const world = { ...tall, exits: { left: null, right: null, up: { x0: 32, x1: 300 }, down: null } };
    const random = rng(1);
    let s = createBrain({ inner: newInner(0), world, seed: 1, now: 0 });
    const senses = (moments = []) => ({ snapshot: SNAP, moments, mode: "adaptive", reducedMotion: false });
    s = step(s, 0.1, senses(wants("up")[0] ? [wants("up")[0].moment] : []), random).state;
    for (let i = 0; i < 400 && !(s.body.climb && s.body.y < 300); i++) s = step(s, 0.1, senses(), random).state;
    expect(s.body.climb).toBe("left");
    // the window above stopped waiting: nothing pulls it up any more
    s = step(s, 0.1, senses([{ type: "house", waitingElsewhere: null, focusedElsewhere: null }]), random).state;
    return { s, random, senses, world };
  };
  test("1: back after more than a minute away mid-climb, it isn't left clinging to the side", () => {
    let { s, random, senses } = climbing();
    s = step(s, 61, senses(), random).state;
    for (let i = 0; i < 50 && !s.body.grounded; i++) s = step(s, 0.1, senses(), random).state;
    expect(s.body).toMatchObject({ grounded: true, y: 400 });
    expect(s.body.climb).toBeUndefined();
    expect(s.body.through).toBeUndefined();
  });
  test("2: picked up mid-climb and let go, it falls like any cat", () => {
    let { s, random, senses } = climbing();
    s = step(s, 0.1, senses([{ type: "interact", action: "hold", x: 300, y: 200 }]), random).state;
    expect(s.body.climb).toBeUndefined();
    expect(s.body.through).toBeUndefined();
    s = step(s, 0.1, senses([{ type: "interact", action: "drop" }]), random).state;
    for (let i = 0; i < 50 && !s.body.grounded; i++) s = step(s, 0.1, senses(), random).state;
    expect(s.body).toMatchObject({ grounded: true, y: 400 });
  });
  test("3: a visit goes on once the cat stands, whatever its way through was", () => {
    const world = { ...tall, exits: { left: null, right: null, up: { x0: 32, x1: 300 }, down: null } };
    const random = rng(1);
    let s = createBrain({ inner: newInner(0), world, seed: 1, now: 0 });
    s = { ...s, body: { ...s.body, through: "down" } }; // left over from a trip cut short
    const frames = [];
    s = step(s, 0.1, { snapshot: SNAP, moments: [wants("up")[0].moment], mode: "adaptive" }, random).state;
    for (let i = 0; i < 300; i++) {
      const out = step(s, 0.1, { snapshot: SNAP, moments: [], mode: "adaptive" }, random);
      s = out.state;
      frames.push(out.render.name);
    }
    expect(frames.some((n) => /^wall/.test(n))).toBe(true);
  });
  test("entering from the left it walks in from the edge", () => {
    let s = createBrain({ inner: newInner(0), world: { ...floor, exits: { left: { land: 84 }, right: null } }, seed: 1, now: 0 });
    s = enter(s, { side: "left", y: 84 });
    expect(s.body.x).toBeLessThan(0);
    const random = rng(1);
    for (let i = 0; i < 30; i++) s = step(s, 0.1, { snapshot: SNAP, moments: [], mode: "adaptive", reducedMotion: false }, random).state;
    expect(s.body.x).toBeGreaterThanOrEqual(28);
  });
  // The window you look at: the keeper says so once you have looked a moment, and the cat goes.
  const looks = (side, hops = 1) => [{ at: 1, moment: { type: "house", waitingElsewhere: null, focusedElsewhere: { id: "b", side, hops } } }];
  test("the window you look at pulls it at once, whatever it was doing and however low the bond", () => {
    const world = { ...floor, exits: { left: null, right: { land: 84 } } };
    for (const seed of [1, 2, 3, 4, 5])
      for (const snap of [{}, { status: "working" }, { typing: { length: 3, cursor: 40 } }, { streaming: true }]) {
        const frames = run(snap, 12, { world, seed, moments: looks("right") });
        // within the step after the news, and it stays at it until it is out of the side
        expect(frames.filter((f) => f.t >= 1.1 && f.t <= 5).every((f) => f.behavior === "visit")).toBe(true);
        expect(frames.some((f) => f.render.x >= 560 - 33)).toBe(true);
      }
  });
  test("a short way to the window you look at it walks, a long way it runs; with a high bond it runs", () => {
    const pace = (width, bond) => {
      const world = { width, height: 84, platforms: [{ x0: 0, x1: width - 1, y: 84 }], props: [], exits: { left: null, right: { land: 84 } } };
      const f = run({}, 3, { world, moments: looks("right"), inner: { ...newInner(0), bond } });
      const x = (t) => f.find((e) => e.t >= t - 1e-9).render.x;
      return x(2.5) - x(1.5); // px in a second, once it is under way
    };
    expect(pace(300, 0)).toBeLessThan(40);
    expect(pace(1200, 0)).toBeGreaterThan(60);
    expect(pace(300, 0.8)).toBeGreaterThan(60);
  });
  test("a visit that can't get there gives up, and doesn't set off again at once", () => {
    // the span it should drop through is past where its middle can go
    const world = { ...tall, exits: { left: null, right: null, up: null, down: { x0: 545, x1: 556 } } };
    const frames = run({}, 60, { world, moments: looks("down") });
    expect(frames.filter((f) => f.t > 3 && f.t < 30).every((f) => f.behavior === "visit")).toBe(true);
    expect(frames.filter((f) => f.t > 36 && f.t < 50).some((f) => f.behavior === "visit")).toBe(false);
    expect(frames.every((f) => f.render.y === 400)).toBe(true);
  });
  test("a cat that doesn't walk is not pulled: nothing restarts what it is doing", () => {
    const world = { ...floor, exits: { left: null, right: { land: 84 } } };
    for (const opts of [{ mode: "calm" }, { reducedMotion: true }]) {
      const frames = run({}, 20, { world, moments: looks("right"), ...opts });
      expect(behaviorsDuring(frames).has("visit")).toBe(false);
      // behaviors end by themselves: a sit is over within its ten seconds
      expect(behaviorsDuring(frames).size).toBeGreaterThan(1);
    }
  });
  test("a new cat stands on the floor, not up on a ledge", () => {
    const world = { ...tall, platforms: [...tall.platforms, { x0: 0, x1: 559, y: 120 }] };
    expect(createBrain({ inner: newInner(0), world, seed: 1, now: 0 }).body).toMatchObject({ y: 400, grounded: true });
  });
  test("through the door it comes in on the floor by the side, not on the highest ledge there", () => {
    const world = { ...tall, platforms: [...tall.platforms, { x0: 0, x1: 559, y: 120 }] };
    const s = createBrain({ inner: newInner(0), world, seed: 1, now: 0 });
    expect(enter(s, { side: "left" }).body).toMatchObject({ x: 0, y: 400, grounded: true, facing: "right" });
    expect(enter(s, { side: "right" }).body).toMatchObject({ x: 560 - 64, y: 400, grounded: true, facing: "left" });
  });
  test("from the window above it falls in through the top where it was, and lands", () => {
    const random = rng(1);
    let s = enter(createBrain({ inner: newInner(0), world: tall, seed: 1, now: 0 }), { way: "above", x: 300 });
    expect(s.body).toMatchObject({ x: 300, y: 0, grounded: false, through: "from-above" });
    const seen = [];
    for (let i = 0; i < 60 && !s.body.grounded; i++) {
      const out = step(s, 1 / 30, { snapshot: SNAP, moments: [], mode: "adaptive" }, random);
      s = out.state;
      seen.push(out.render);
    }
    expect(s.body).toMatchObject({ x: 300, y: 400, grounded: true });
    expect(seen.every((r) => r.x === 300)).toBe(true);
    expect(seen.some((r) => r.name === "S1")).toBe(true);
    expect(seen.some((r) => /^[NS][EW]1$/.test(r.name))).toBe(false);
  });
  test("from the window below it climbs in through the floor, with no frame of a jump as it gets up on it", () => {
    const random = rng(1);
    let s = enter(createBrain({ inner: newInner(0), world: tall, seed: 1, now: 0 }), { way: "below", x: 300 });
    expect(s.body).toMatchObject({ x: 300, y: 464, grounded: false, through: "from-below" });
    const names = [];
    for (let i = 0; i < 60 && !s.body.grounded; i++) {
      const out = step(s, 1 / 30, { snapshot: SNAP, moments: [], mode: "adaptive" }, random);
      s = out.state;
      names.push(out.render.name);
    }
    expect(s.body).toMatchObject({ x: 300, y: 400, grounded: true });
    expect(names.length).toBeGreaterThan(10);
    expect(names.every((n) => n === "N1" || n === "N2")).toBe(true);
  });
  test("a cat that doesn't walk comes in standing, whole inside the room", () => {
    const world = { ...tall, exits: { left: { land: 400 }, right: { land: 400 } } };
    const s = createBrain({ inner: newInner(0), world, seed: 1, now: 0 });
    expect(enter(s, { way: "above", x: 300, still: true }).body).toMatchObject({ x: 300, y: 400, grounded: true });
    expect(enter(s, { way: "below", x: 900, still: true }).body).toMatchObject({ x: 560 - 64, y: 400, grounded: true });
    expect(enter(s, { side: "left", still: true }).body.x).toBe(0);
    expect(enter(s, { side: "right", still: true }).body.x).toBe(560 - 64);
  });
  test("having walked in through a side it goes on clear of it, at the pace it came at", () => {
    const world = { ...floor, exits: { left: { land: 84 }, right: null } };
    const random = rng(1);
    let s = createBrain({ inner: newInner(0), world, seed: 1, now: 0 });
    s = cameIn({ ...s, body: { ...s.body, x: -31, vx: 70 } }, "left");
    const seen = [];
    for (let i = 0; i < 30; i++) {
      const out = step(s, 0.1, { snapshot: SNAP, moments: [], mode: "adaptive" }, random);
      s = out.state;
      seen.push(out);
    }
    expect(seen[0].behavior).toBe("arrive");
    expect(seen[9].render.x - seen[4].render.x).toBeGreaterThan(30); // running: 35 px in half a second
    expect(s.body.x).toBeGreaterThanOrEqual(42);
  });
  test("half in from the room next door, it comes all the way in whatever cuts in on it", () => {
    const random = rng(1);
    let s = createBrain({ inner: newInner(0), world: floor, seed: 1, now: 0 });
    s = cameIn({ ...s, body: { ...s.body, x: -60, vx: 35, entering: true } }, "left");
    // petted the moment it shows its nose: it purrs, and still walks in from under the side
    const pet = { type: "interact", action: "pet" };
    const seen = [];
    for (let i = 0; i < 40; i++) {
      const out = step(s, 0.1, { snapshot: SNAP, moments: i % 5 === 0 && i < 20 ? [pet] : [], mode: "adaptive" }, random);
      s = out.state;
      seen.push(out);
    }
    expect(seen.slice(0, 15).every((f) => f.behavior === "purr")).toBe(true);
    expect(s.body.x).toBeGreaterThanOrEqual(0);
    expect(s.body.entering).toBeUndefined();
    for (let i = 1; i < seen.length; i++) expect(seen[i].render.x - seen[i - 1].render.x).toBeLessThanOrEqual(8);
    // a cat that doesn't walk is put inside at once
    let still = cameIn({ ...createBrain({ inner: newInner(0), world: floor, seed: 1, now: 0 }) }, "left");
    still = { ...still, body: { ...still.body, x: -60, entering: true } };
    still = step(still, 0.1, { snapshot: SNAP, moments: [], mode: "calm" }, random).state;
    expect(still.body.x).toBe(0);
    expect(still.body.entering).toBeUndefined();
  });
  test("on its way through to a window further on it doesn't stop to arrive", () => {
    const world = { ...floor, exits: { left: { land: 84 }, right: { land: 84 } } };
    const random = rng(1);
    let s = createBrain({ inner: newInner(0), world, seed: 1, now: 0 });
    s = step(s, 0.1, { snapshot: SNAP, moments: [looks("right", 2)[0].moment], mode: "adaptive" }, random).state;
    s = cameIn({ ...s, body: { ...s.body, x: -31, vx: 70 } }, "left");
    const seen = new Set();
    for (let i = 0; i < 30; i++) {
      const out = step(s, 0.1, { snapshot: SNAP, moments: [], mode: "adaptive" }, random);
      s = out.state;
      seen.add(out.behavior);
    }
    expect([...seen]).toEqual(["visit"]);
  });
  test("coming at the climb from outside the room (in from the side the span ends at) it still gets to it", () => {
    const world = { ...tall, exits: { left: null, right: { land: 400 }, up: { x0: 32, x1: 528 }, down: null } };
    const random = rng(1);
    let s = createBrain({ inner: newInner(0), world, seed: 1, now: 0 });
    s = step(s, 0.1, { snapshot: SNAP, moments: [looks("up")[0].moment], mode: "adaptive" }, random).state;
    // handed over from the room on the right, half way across the gap
    s = { ...s, body: { ...s.body, x: 560 - 32 + 20, vx: -70, entering: true } };
    const names = new Set();
    for (let i = 0; i < 200; i++) {
      const out = step(s, 1 / 30, { snapshot: SNAP, moments: [], mode: "adaptive" }, random);
      s = out.state;
      names.add(out.render.name);
    }
    expect(Math.abs(s.body.x - (560 - 64))).toBeLessThanOrEqual(2); // against the side
    expect(names.has("wallE1") && names.has("wallE2")).toBe(true);
  });
  test("asleep, it lets you look at the other window a few seconds more, then gets up with a stretch and goes", () => {
    const world = { ...floor, exits: { left: null, right: { land: 84 } } };
    const tired = { ...newInner(0), energy: 0.1 };
    const at = (t) => [{ at: t, moment: looks("right")[0].moment }];
    const frames = run({}, 20, { world, inner: tired, moments: at(6) });
    const during = (a, b) => frames.filter((f) => f.t > a + 1e-9 && f.t <= b + 1e-9);
    expect(during(4, 8.9).every((f) => f.behavior === "sleep")).toBe(true);
    const up = during(9.1, 10.1);
    expect(up.every((f) => f.behavior === "visit" && f.render.pose === "stretch" && f.render.name === "tired")).toBe(true);
    expect(new Set(up.map((f) => f.render.x)).size).toBe(1);
    expect(during(10.5, 20).some((f) => f.render.x >= 560 - 33)).toBe(true);
    // a window that waits for you wakes it at once, and it doesn't stop to stretch
    const waits = [{ at: 6, moment: { type: "house", waitingElsewhere: { id: "b", side: "right", hops: 1 }, focusedElsewhere: null } }];
    const woken = run({}, 9, { world, inner: tired, moments: waits });
    const then = woken.filter((f) => f.t > 6.05);
    expect(then.every((f) => f.behavior === "visit")).toBe(true);
    expect(then.some((f) => f.render.pose === "stretch")).toBe(false);
    expect(then.at(-1).render.x).toBeGreaterThan(then[0].render.x + 60);
  });
  test("up on a ledge with no way on from there, it gathers and lets itself down through it first", () => {
    const ledge = { x0: 0, x1: 559, y: 200 };
    const world = { ...tall, platforms: [...tall.platforms, ledge], exits: { left: null, right: null } };
    const random = rng(1);
    let s = createBrain({ inner: newInner(0), world, seed: 1, now: 0 });
    s = { ...s, body: { ...s.body, y: 200 } };
    const news = { type: "house", waitingElsewhere: null, focusedElsewhere: { id: "b", side: "right", hops: 1, down: true } };
    const seen = [];
    for (let i = 0; i < 60; i++) {
      const out = step(s, 1 / 30, { snapshot: SNAP, moments: i === 0 ? [news] : [], mode: "adaptive" }, random);
      s = out.state;
      seen.push({ ...out.render, behavior: out.behavior, grounded: s.body.grounded });
    }
    expect(seen.every((f) => f.behavior === "visit")).toBe(true);
    // a moment gathered on the ledge, then down where it stood: never off to the side
    expect(seen.slice(0, 8).every((f) => f.y === 200 && /^[EW]2$/.test(f.name))).toBe(true);
    expect(new Set(seen.map((f) => f.x)).size).toBe(1);
    expect(seen.some((f) => f.name === "S1")).toBe(true);
    expect(s.body).toMatchObject({ y: 400, grounded: true });
  });
  test("the floor moving under a standing cat takes it along: no jump up to it, no fall after it", () => {
    const at = (height) => ({ ...floor, height, platforms: [{ x0: 0, x1: 559, y: height }] });
    const s = createBrain({ inner: newInner(0), world: at(200), seed: 1, now: 0 });
    expect(setWorld(s, at(260), { same: true }).body).toMatchObject({ y: 260, grounded: true });
    expect(setWorld(s, at(140), { same: true }).body).toMatchObject({ y: 140, grounded: true });
    // another room's world is not the floor it stood on: it falls to it like anything else
    expect(setWorld(s, at(260)).body).toMatchObject({ y: 200, grounded: false });
    // and a cat up on a ledge stays on its ledge
    const ledge = { x0: 0, x1: 559, y: 120 };
    const up = { ...s, world: { ...at(200), platforms: [...at(200).platforms, ledge] }, body: { ...s.body, y: 120 } };
    expect(setWorld(up, { ...at(260), platforms: [...at(260).platforms, ledge] }, { same: true }).body).toMatchObject({ y: 120, grounded: true });
  });
  test("a nap lasts while nothing happens", () => {
    const frames = run({}, 60, { moments: [{ at: 1, moment: { type: "interact", action: "nap" } }] });
    expect(frames.filter((f) => f.t > 5).every((f) => f.behavior === "sleep")).toBe(true);
  });
  test("a greeting walks all the way to the prompt", () => {
    const world = { ...floor, prompt: { x: 56 } };
    const frames = run({}, 12, { world, moments: [{ at: 1, moment: { type: "returned" } }] });
    const greeting = frames.filter((f) => f.behavior === "greet");
    expect(greeting.length).toBeGreaterThan(0);
    expect(Math.min(...greeting.map((f) => Math.abs(f.render.x + 32 - 56)))).toBeLessThanOrEqual(2);
  });
  test("render names a neko frame", () => {
    const frames = run({}, 6, { world: { ...floor, prompt: { x: 480 } }, inner: { ...newInner(0), bond: 0.9 }, moments: [{ at: 1, moment: { type: "returned" } }] });
    for (const { render } of frames) {
      expect(FRAMES).toContain(render.name);
      expect(typeof render.edits).toBe("object");
      expect(Number.isFinite(render.rise)).toBe(true);
      expect(Array.isArray(render.dust)).toBe(true);
    }
    const names = new Set(frames.map((f) => f.render.name));
    // it sits, sets off and runs on the neko's two frames, up a sprite pixel in flight
    expect(frames[0].render.name).toBe("idle");
    for (const n of ["E1", "E2"]) expect(names.has(n)).toBe(true);
    const flights = frames.filter((f) => f.render.name === "E1").map((f) => f.render.rise);
    expect(flights.filter((r) => r === 2).length).toBeGreaterThan(flights.length / 2);
    expect(flights.every((r) => r === 2 || r === 0)).toBe(true); // 0 as it sets off, still slow
    expect(frames.some((f) => f.render.dust.length > 0)).toBe(true);
  });
  test("a walk to a mark brakes and stops on it ±2 px", () => {
    const random = rng(1);
    let s = createBrain({ inner: { ...newInner(0), bond: 0.9 }, world: { ...floor, prompt: { x: 480 } }, seed: 1, now: 0 });
    const mids = [];
    for (let i = 0; i < 50; i++) {
      const out = step(s, 0.1, { snapshot: SNAP, moments: i === 0 ? [{ type: "returned" }] : [], mode: "adaptive", reducedMotion: false }, random);
      s = out.state;
      if (out.behavior !== "greet") break;
      mids.push(s.body.x + 32);
    }
    const moves = mids.slice(1).map((m, i) => ({ from: mids[i], dx: m - mids[i] }));
    // full pace is 70 px/s; within the last 12 px it is braking towards 37.5 px/s
    expect(Math.max(...moves.map((m) => m.dx))).toBeCloseTo(7, 5);
    const near = moves.filter((m) => m.dx > 0 && 480 - m.from <= 12);
    expect(near.length).toBeGreaterThan(0);
    for (const m of near) expect(m.dx).toBeLessThan(5.7);
    const at = mids.findIndex((m) => Math.abs(m - 480) <= 2);
    expect(at).toBeGreaterThan(0);
    const after = mids.slice(at, at + 9);
    expect(after.length).toBe(9);
    for (const m of after) expect(Math.abs(m - 480)).toBeLessThanOrEqual(2);
  });
  test("a walk to a mark that ends at a closed side stops there without scratching the wall", () => {
    const frames = run({}, 8, { world: { ...floor, prompt: { x: 559 } }, inner: { ...newInner(0), bond: 0.9 }, moments: [{ at: 1, moment: { type: "returned" } }] });
    expect(frames.some((f) => /^wall/.test(f.render.name))).toBe(false);
    expect(Math.max(...xs(frames))).toBeGreaterThanOrEqual(560 - 64 - 2);
  });
  test("it scratches a wall only on a wander it set out on for that wall, for a stroke you can see", () => {
    const scratched = new Set();
    let runs = 0;
    for (const seed of [1, 2, 3, 4, 5]) {
      const frames = run({}, 600, { mode: "lively", seed, inner: { ...newInner(0), energy: 0.9 }, world: { ...floor, width: 300, platforms: [{ x0: 0, x1: 299, y: 84 }] } });
      frames.forEach((f, i) => {
        if (!/^wall/.test(f.render.name)) return;
        scratched.add(f.behavior);
        if (!/^wall/.test(frames[i - 1]?.render.name ?? "")) runs++;
      });
      // each scratch lasts about a second (10 Hz frames)
      const lengths = [];
      let n = 0;
      for (const f of frames) if (/^wall/.test(f.render.name)) n++; else if (n) (lengths.push(n), (n = 0));
      for (const l of lengths) expect(l).toBeGreaterThanOrEqual(10);
    }
    expect(runs).toBeGreaterThan(0);
    expect([...scratched]).toEqual(["wander"]);
  });
  test("grooming is one bout inside a sit, not a flicker in and out of it", () => {
    for (const seed of [1, 2, 3]) {
      const frames = run({}, 600, { mode: "calm", seed });
      let starts = 0, behaviorStarts = 0;
      frames.forEach((f, i) => {
        if (/^groom/.test(f.render.name) && !/^groom/.test(frames[i - 1]?.render.name ?? "")) starts++;
        if (f.behavior === "groom" && frames[i - 1]?.behavior !== "groom") behaviorStarts++;
      });
      expect(starts).toBeLessThanOrEqual(behaviorStarts);
    }
  });
  test("calm mode never walks; lively mode walks while you type", () => {
    const calm = xs(run({ status: "working" }, 60, { mode: "calm" }));
    expect(Math.max(...calm) - Math.min(...calm)).toBeLessThanOrEqual(7);
    const lively = xs(run({ status: "idle", typing: { length: 3, cursor: 21 } }, 60, { mode: "lively" }));
    expect(Math.max(...lively) - Math.min(...lively)).toBeGreaterThan(14);
  });
  test("reduced motion: pose changes only, x never moves", () => {
    const frames = run({ status: "working" }, 60, { reducedMotion: true, moments: [{ at: 5, moment: { type: "interact", action: "play" } }] });
    expect(new Set(xs(frames)).size).toBe(1);
    expect(new Set(frames.map((f) => f.render.y)).size).toBe(1);
  });
  test("the same seed gives the same minute", () => expect(trace(rng(7))).toEqual(trace(rng(7))));
  test("every behavior the brain names is in BEHAVIORS", () => {
    const names = new Set(BEHAVIORS.map((b) => b.name));
    for (const n of ["sit", "watch", "groom", "look", "loaf", "sleep", "wander", "pace", "chase-tail", "bat-yarn", "pounce", "read", "type", "stretch", "startle", "attend", "purr", "chase-spot", "greet"])
      expect(names.has(n)).toBe(true);
  });
  test("the render stays inside the world", () => {
    for (const f of run({ status: "working" }, 60, { mode: "lively", seed: 3 })) {
      expect(f.render.x).toBeGreaterThanOrEqual(0);
      expect(f.render.x).toBeLessThanOrEqual(560 - 64);
      expect(Number.isInteger(f.render.x) && Number.isInteger(f.render.y)).toBe(true);
    }
  });
  test("setWorld clamps the cat into a smaller world", () => {
    let s = createBrain({ inner: newInner(0), world: floor, seed: 1, now: 0 });
    s = { ...s, body: { ...s.body, x: 490 } };
    s = setWorld(s, { ...floor, width: 280, platforms: [{ x0: 0, x1: 279, y: 84 }] });
    expect(s.body.x).toBeLessThanOrEqual(280 - 64);
  });
  test("Review Focus 2: a 10-minute dt applies time away and the next frame is sane", () => {
    const random = rng(1);
    let s = createBrain({ inner: { ...newInner(0), energy: 0.05 }, world: floor, seed: 1, now: 0 });
    const out = step(s, 600, { snapshot: SNAP, moments: [], mode: "adaptive", reducedMotion: false }, random);
    expect(Number.isFinite(out.render.x)).toBe(true);
    expect(out.state.inner.energy).toBeGreaterThanOrEqual(0.05);
    expect(out.behavior).toBe("sleep");
  });
  test("a 2 s stall is stepped in quarter seconds, not one jump", () => {
    const random = rng(1);
    let s = createBrain({ inner: newInner(0), world: { ...floor, width: 1400, platforms: [{ x0: 0, x1: 1399, y: 84 }] }, seed: 1, now: 0 });
    const out = step(s, 2, { snapshot: SNAP, moments: [], mode: "adaptive", reducedMotion: false }, random);
    expect(Number.isFinite(out.render.x)).toBe(true);
    expect(out.render.y).toBe(84);
  });
});
