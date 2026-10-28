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

const floor = { width: 80, height: 4, platforms: [{ x0: 0, x1: 79, y: 3 }], props: [] };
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
    const seen = behaviorsDuring(run({ status: "idle", typing: { length: 12, cursor: 12 } }, 60));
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
    const world = { ...floor, prompt: { x: 60 } };
    const frames = run({ status: "waiting", blockedOn: "permission" }, 10, { world });
    const last = frames.at(-1);
    expect(last.behavior).toBe("attend");
    expect(last.render.effects.some((e) => e.glyph === "?")).toBe(true);
    expect(Math.abs(last.render.x + 4 - 60)).toBeLessThanOrEqual(6);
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
    const world = { width: 80, height: 20, platforms: [{ x0: 0, x1: 79, y: 19 }, { x0: 30, x1: 60, y: 8 }], props: [] };
    const frames = run({}, 4, { world, moments: [
      { at: 1, moment: { type: "interact", action: "hold", x: 44, y: 3 } },
      { at: 1.5, moment: { type: "interact", action: "hold", x: 46, y: 4 } },
      { at: 2, moment: { type: "interact", action: "drop", x: 46, y: 4 } },
    ] });
    const held = frames.find((f) => f.t >= 1.6 && f.t < 2);
    expect(held.render.x + 4).toBe(46);
    expect(held.render.y).toBe(5);
    expect(frames.at(-1).render).toMatchObject({ y: 8 });
  });
  test("a click on the yarn sends it rolling", () => {
    const frames = run({}, 3, { moments: [
      { at: 0.5, moment: { type: "interact", action: "play" } },
      { at: 2, moment: { type: "interact", action: "bat" } },
    ] });
    const x = (t) => frames.find((f) => Math.abs(f.t - t) < 0.05).render.props[0].x;
    expect(Math.abs(x(2.5) - x(2))).toBeGreaterThan(1);
  });
  test("a window waiting next door pulls it to that edge", () => {
    const world = { ...floor, exits: { left: false, right: true } };
    const frames = run({}, 15, { world, moments: [{ at: 1, moment: { type: "house", waitingElsewhere: { id: "b", side: "right" }, focusedElsewhere: null } }] });
    expect(behaviorsDuring(frames).has("visit")).toBe(true);
    expect(frames.some((f) => f.render.x > 80 - 9)).toBe(true);
  });
  test("entering from the left it walks in from the edge", () => {
    let s = createBrain({ inner: newInner(0), world: { ...floor, exits: { left: true, right: false } }, seed: 1, now: 0 });
    s = enter(s, { side: "left", y: 3 });
    expect(s.body.x).toBeLessThan(0);
    const random = rng(1);
    for (let i = 0; i < 30; i++) s = step(s, 0.1, { snapshot: SNAP, moments: [], mode: "adaptive", reducedMotion: false }, random).state;
    expect(s.body.x).toBeGreaterThanOrEqual(4);
  });
  test("a nap lasts while nothing happens", () => {
    const frames = run({}, 60, { moments: [{ at: 1, moment: { type: "interact", action: "nap" } }] });
    expect(frames.filter((f) => f.t > 5).every((f) => f.behavior === "sleep")).toBe(true);
  });
  test("a greeting walks all the way to the prompt", () => {
    const world = { ...floor, prompt: { x: 8 } };
    const frames = run({}, 12, { world, moments: [{ at: 1, moment: { type: "returned" } }] });
    const greeting = frames.filter((f) => f.behavior === "greet");
    expect(greeting.length).toBeGreaterThan(0);
    expect(Math.min(...greeting.map((f) => Math.abs(f.render.x + 4 - 8)))).toBeLessThanOrEqual(1);
  });
  test("calm mode never walks; lively mode walks while you type", () => {
    const calm = xs(run({ status: "working" }, 60, { mode: "calm" }));
    expect(Math.max(...calm) - Math.min(...calm)).toBeLessThanOrEqual(1);
    const lively = xs(run({ status: "idle", typing: { length: 3, cursor: 3 } }, 60, { mode: "lively" }));
    expect(Math.max(...lively) - Math.min(...lively)).toBeGreaterThan(2);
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
      expect(f.render.x).toBeLessThanOrEqual(80 - 9);
      expect(Number.isInteger(f.render.x) && Number.isInteger(f.render.y)).toBe(true);
    }
  });
  test("setWorld clamps the cat into a smaller world", () => {
    let s = createBrain({ inner: newInner(0), world: floor, seed: 1, now: 0 });
    s = { ...s, body: { ...s.body, x: 70 } };
    s = setWorld(s, { ...floor, width: 40, platforms: [{ x0: 0, x1: 39, y: 3 }] });
    expect(s.body.x).toBeLessThanOrEqual(31);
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
    let s = createBrain({ inner: newInner(0), world: { ...floor, width: 200, platforms: [{ x0: 0, x1: 199, y: 3 }] }, seed: 1, now: 0 });
    const out = step(s, 2, { snapshot: SNAP, moments: [], mode: "adaptive", reducedMotion: false }, random);
    expect(Number.isFinite(out.render.x)).toBe(true);
    expect(out.render.y).toBe(3);
  });
});
