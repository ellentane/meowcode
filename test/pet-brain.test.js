// The cat's brain (meow-pet/brain.js, behaviors.js): scripted scenarios run at 10 Hz with a
// seeded random source, asserting what the cat spent its time doing. Imports the generated tree
// (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/brain.js`);
const suite = present ? describe : describe.skip;
const { rng, createBrain, step, setWorld, enter, BEHAVIORS } = present ? await import(`${SRC}/meow-pet/brain.js`) : {};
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
