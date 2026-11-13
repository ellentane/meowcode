// The cat's gait (meow-pet/gait.js): the neko's run, from the brain's wish to walk to a ground speed
// and a frame. Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/gait.js`);
const suite = present ? describe : describe.skip;
const { RUN_PX, WALK_PX, newGait, stepGait } = present ? await import(`${SRC}/meow-pet/gait.js`) : {};

const open = { walk: 0, run: true, left: null, wall: false, grounded: true, vy: 0 };

// A body that does what the gait says: drive() steps the gait and moves x by its ground speed.
function cat(x = 100) {
  const c = { g: newGait(), x, trace: [] };
  c.drive = (dt, input) => {
    const r = stepGait(c.g, dt, { ...open, ...input, x: c.x });
    c.g = r.g;
    if (r.vx !== null) c.x += r.vx * dt;
    c.trace.push({ ...r, x: c.x, phase: r.g.phase });
    return r;
  };
  return c;
}
const collapse = (list) => list.filter((v, i) => i === 0 || v !== list[i - 1]);

suite("newGait", () => {
  test("starts still, facing east", () => {
    expect(newGait()).toEqual({ phase: "still", t: 0, step: 0, dir: 1, x0: 0, v: 0, v0: 0, kicked: false });
    expect([RUN_PX, WALK_PX]).toEqual([70, 35]);
  });
  test("returns a new gait and leaves the one it was given alone", () => {
    const g = newGait();
    const r = stepGait(g, 1 / 60, { ...open, walk: 1, x: 0 });
    expect(g).toEqual(newGait());
    expect(r.g).not.toBe(g);
  });
  test("a still cat has nothing to say and does not move", () => {
    const r = stepGait(newGait(), 1 / 60, { ...open, x: 0 });
    expect([r.name, r.vx, r.rise, r.dust]).toEqual([null, 0, 0, []]);
  });
});

suite("setting off", () => {
  test("sets off with a held gather", () => {
    const c = cat();
    for (let i = 0; i < 8; i++) {
      const r = c.drive(1 / 60, { walk: 1 });
      expect([r.name, r.vx, r.g.phase]).toEqual(["E2", 0, "antic"]);
    }
    expect(c.drive(1 / 60, { walk: 1 }).g.phase).toBe("run");
    expect(c.drive(1 / 60, { walk: 1 }).vx).toBeGreaterThan(0);
  });
  test("going west gathers on W2", () => {
    const c = cat();
    expect(c.drive(1 / 60, { walk: -1 }).name).toBe("W2");
  });
  test("letting go during the gather stands still", () => {
    const c = cat();
    c.drive(1 / 60, { walk: 1 });
    expect(c.drive(1 / 60, { walk: 0 }).g.phase).toBe("still");
  });
});

suite("the run", () => {
  // at 240 steps a second a frame switch is placed to within 0.3 px
  const runFor = (seconds, input) => {
    const c = cat();
    for (let i = 0; i < seconds * 240; i++) c.drive(1 / 240, input);
    return c;
  };
  test("the run holds flight 11 px and gather 8", () => {
    const c = runFor(3, { walk: 1 });
    const run = c.trace.filter((s) => s.phase === "run");
    const segments = [];
    for (const s of run) {
      const last = segments[segments.length - 1];
      if (last?.name === s.name) last.to = s.x;
      else segments.push({ name: s.name, from: s.x, to: s.x });
    }
    // the first segment starts part way into a flight and the speed is still easing in
    const steady = segments.slice(4, -1).map((s) => ({ name: s.name, px: s.to - s.from }));
    expect(steady.length).toBeGreaterThan(10);
    expect(collapse(steady.map((s) => s.name)).length).toBe(steady.length);
    for (const s of steady) expect(Math.abs(s.px - (s.name === "E1" ? 11 : 8))).toBeLessThan(0.6);
    expect(new Set(steady.map((s) => s.name))).toEqual(new Set(["E1", "E2"]));
  });
  test("at a run, rise is S on flight, 0 on gather", () => {
    const c = runFor(1, { walk: 1 });
    const run = c.trace.filter((s) => s.phase === "run");
    // once it is past a walk's pace: it sets off with its feet down
    const fast = run.filter((s) => s.vx > 36);
    expect(fast.filter((s) => s.name === "E1").every((s) => s.rise === 2)).toBe(true);
    expect(run.filter((s) => s.name === "E2").every((s) => s.rise === 0)).toBe(true);
    expect(new Set(run.map((s) => s.rise))).toEqual(new Set([0, 2]));
    expect(run.filter((s) => s.vx <= 36).every((s) => s.rise === 0)).toBe(true);
  });
  test("at a walk a foot is always down: no rise on either frame", () => {
    const c = runFor(3, { walk: 1, run: false });
    const walk = c.trace.filter((s) => s.phase === "run");
    expect(new Set(walk.map((s) => s.name))).toEqual(new Set(["E1", "E2"]));
    expect(walk.every((s) => s.rise === 0)).toBe(true);
  });
  test("eases in over 0.2 s and tops out at 70 px/s", () => {
    const c = runFor(1, { walk: 1 });
    const speeds = c.trace.filter((s) => s.phase === "run").map((s) => s.vx);
    expect(speeds[0]).toBeLessThan(5);
    expect(Math.max(...speeds)).toBeCloseTo(70, 5);
  });
  test("walk is the same two frames at a slower cadence", () => {
    const c = runFor(2, { walk: 1, run: false });
    const moving = c.trace.filter((s) => s.vx > 0);
    expect(Math.max(...moving.map((s) => s.vx))).toBeCloseTo(35, 5);
    expect(new Set(moving.map((s) => s.name))).toEqual(new Set(["E1", "E2"]));
  });
  test("running west mirrors the frames", () => {
    const c = runFor(1, { walk: -1 });
    expect(new Set(c.trace.map((s) => s.name))).toEqual(new Set(["W1", "W2"]));
    expect(c.x).toBeLessThan(100);
  });
});

suite("zero dt", () => {
  const finite = (v) => v === null || Number.isFinite(v);
  test("never makes a NaN, in any phase", () => {
    const stepsTo = (phase, input) => {
      const c = cat();
      for (let i = 0; i < 600 && c.g.phase !== phase; i++) c.drive(1 / 60, input(c));
      expect(c.g.phase).toBe(phase);
      return c;
    };
    const run = (c) => ({ walk: 1, left: 400 - c.x, wall: true });
    const cats = {
      still: cat(),
      antic: stepsTo("antic", run),
      run: stepsTo("run", run),
      skid: stepsTo("skid", run),
      scratch: stepsTo("scratch", (c) => ({ ...run(c), walk: c.g.phase === "skid" ? 0 : 1 })),
      turn: (() => {
        const c = stepsTo("run", run);
        for (let i = 0; i < 600 && c.g.phase !== "turn"; i++) c.drive(1 / 60, { walk: -1 });
        return c;
      })(),
    };
    expect(Object.keys(cats)).toHaveLength(6);
    for (const [phase, c] of Object.entries(cats)) {
      for (const input of [{ walk: 1 }, { walk: 0 }, { walk: -1, left: 0 }, { walk: 1, left: 400 - c.x, wall: true }]) {
        const r = stepGait(c.g, 0, { ...open, ...input, x: c.x });
        expect([phase, finite(r.vx)]).toEqual([phase, true]);
        for (const v of Object.values(r.g)) expect(typeof v === "number" ? Number.isFinite(v) : true).toBe(true);
      }
    }
    const air = stepGait(newGait(), 0, { ...open, grounded: false, vy: -1, x: 0 });
    expect(air.vx).toBeNull();
  });
  test("a run step of zero length goes nowhere", () => {
    const c = cat();
    for (let i = 0; i < 60; i++) c.drive(1 / 60, { walk: 1 });
    const r = stepGait(c.g, 0, { ...open, walk: 1, x: c.x });
    expect(r.vx).toBe(0);
  });
});

suite("the mark", () => {
  // runs at a mark `dist` px ahead of x = 100, letting go of walk once the gait starts to skid
  function toMark(dist, { wall = false, dt = 1 / 60, seconds = 8 } = {}) {
    const c = cat();
    const mark = 100 + dist;
    let skidding = false;
    for (let i = 0; i < seconds / dt; i++) {
      c.drive(dt, { walk: skidding ? 0 : 1, left: mark - c.x, wall });
      if (c.g.phase === "skid") skidding = true;
    }
    return { c, mark };
  }
  test("brakes evenly and skids about a sprite pixel", () => {
    const c = cat();
    const mark = 300;
    let atMark = null;
    for (let i = 0; i < 60 * 8 && !atMark; i++) {
      c.drive(1 / 60, { walk: 1, left: mark - c.x });
      if (c.g.phase === "skid") atMark = { v0: c.g.v0, x: c.x };
    }
    expect(atMark).not.toBeNull();
    expect(Math.abs(atMark.x - mark)).toBeLessThan(0.02);
    expect(Math.abs(atMark.v0 - 37.5)).toBeLessThan(1);
    let end = atMark.x;
    for (let i = 0; i < 60 && c.g.phase === "skid"; i++) { c.drive(1 / 60, { walk: 0, left: mark - c.x }); end = c.x; }
    expect(c.g.phase).not.toBe("skid");
    expect(Math.abs(end - atMark.x - 1.7)).toBeLessThan(0.3);
  });
  test("the skid is on the gather frame and stops in 0.16 s", () => {
    const c = cat();
    let skid = [];
    for (let i = 0; i < 60 * 8; i++) {
      const r = c.drive(1 / 60, { walk: 1, left: 300 - c.x });
      if (c.trace.length > 1 && c.trace[c.trace.length - 2].phase === "skid") skid.push(r);
      if (skid.length && r.g.phase !== "skid") break;
    }
    expect(skid.every((r) => r.name === "E2")).toBe(true);
    expect(skid[skid.length - 1].vx).toBe(0);
    expect(skid.length * (1 / 60)).toBeCloseTo(0.16, 1);
  });
  test("scratches a wall then stands", () => {
    const { c } = toMark(200, { wall: true });
    expect(collapse(c.trace.map((s) => s.phase))).toEqual(["antic", "run", "skid", "scratch", "still"]);
    const scratch = c.trace.filter((s, i) => s.name?.startsWith("wall") && i > 0);
    const names = collapse(scratch.map((s) => s.name));
    expect(names.slice(0, 4)).toEqual(["wallE1", "wallE2", "wallE1", "wallE2"]);
    // long enough to read as scratching, at a pace you can follow: 5 strokes a second
    expect(scratch.length / 60).toBeCloseTo(1.2, 1);
    expect(names.length).toBeLessThanOrEqual(13);
    expect(scratch.every((s) => s.vx === 0)).toBe(true);
  });
  test("scratches the west wall with the west frames", () => {
    const c = cat(400);
    let skidding = false;
    for (let i = 0; i < 60 * 8; i++) {
      c.drive(1 / 60, { walk: skidding ? 0 : -1, left: c.x - 200, wall: true });
      if (c.g.phase === "skid") skidding = true;
    }
    expect(c.trace.some((s) => s.name === "wallW1")).toBe(true);
    expect(c.trace.some((s) => s.name === "wallE1")).toBe(false);
  });
  test("without a wall it goes straight to still", () => {
    const { c } = toMark(200);
    expect(collapse(c.trace.map((s) => s.phase))).toEqual(["antic", "run", "skid", "still"]);
  });
  test("holding walk into the mark stays still instead of setting off again", () => {
    for (const wall of [true, false]) {
      const c = cat();
      for (let i = 0; i < 60 * 12; i++) c.drive(1 / 60, { walk: 1, left: 300 - c.x, wall });
      const phases = collapse(c.trace.map((s) => s.phase));
      expect(phases).toEqual(wall ? ["antic", "run", "skid", "scratch", "still"] : ["antic", "run", "skid", "still"]);
      expect(c.trace.filter((s) => s.dust.length)).toHaveLength(2);
    }
  });
  describe("at an east mark", () => {
    const mark = 300;
    // the cat has run to the mark, skidded past it and stopped
    const stopped = () => {
      const c = cat();
      let skidding = false;
      for (let i = 0; i < 60 * 8 && !(skidding && c.g.phase === "still"); i++) {
        c.drive(1 / 60, { walk: skidding ? 0 : 1, left: mark - c.x });
        if (c.g.phase === "skid") skidding = true;
      }
      expect(c.g.phase).toBe("still");
      expect(c.x).toBeGreaterThan(mark);
      return c;
    };
    test("walk held toward it keeps the cat still, with no dust", () => {
      const c = stopped(), at = c.x, from = c.trace.length;
      for (let i = 0; i < 120; i++) c.drive(1 / 60, { walk: 1, left: (mark - c.x) * 1 });
      expect(new Set(c.trace.slice(from).map((s) => s.phase))).toEqual(new Set(["still"]));
      expect(c.trace.slice(from).some((s) => s.dust.length)).toBe(false);
      expect(c.x).toBe(at);
    });
    test("walk held away from it sets off the other way", () => {
      // the mark is 1.7 px ahead going west, or there is none; a stale left of -1.7 makes no difference
      for (const left of [1.7, null, -1.7]) {
        const c = stopped();
        const r = c.drive(1 / 60, { walk: -1, left });
        expect([r.name, r.g.phase, r.g.dir]).toEqual(["W2", "antic", -1]);
        const x = c.x;
        for (let i = 0; i < 60; i++) c.drive(1 / 60, { walk: -1, left: null });
        expect(c.g.phase).toBe("run");
        expect(c.x).toBeLessThan(x - 10);
      }
    });
  });
  test("letting go in the open skids and stands, wall or not", () => {
    const c = cat();
    for (let i = 0; i < 60; i++) c.drive(1 / 60, { walk: 1, left: 5000 - c.x, wall: true });
    for (let i = 0; i < 60; i++) c.drive(1 / 60, { walk: 0, left: 5000 - c.x, wall: true });
    expect(collapse(c.trace.slice(60).map((s) => s.phase))).toEqual(["skid", "still"]);
  });
});

suite("turning", () => {
  test("turns facing you, crouched, never on the diving frames", () => {
    const c = cat();
    for (let i = 0; i < 90; i++) c.drive(1 / 60, { walk: 1 });
    expect(c.g.phase).toBe("run");
    const from = c.trace.length;
    for (let i = 0; i < 120 && (c.trace.length === from || c.g.phase !== "run"); i++) c.drive(1 / 60, { walk: -1 });
    expect(c.g.phase).toBe("run");
    const after = c.trace.slice(from);
    expect(collapse(after.map((s) => s.name)).slice(0, 3)).toEqual(["E2", "S2", "W2"]);
    expect(collapse(after.map((s) => s.phase)).slice(0, 4)).toEqual(["skid", "turn", "antic", "run"]);
    expect(after.some((s) => /^[NS][EW]1$/.test(s.name ?? ""))).toBe(false);
    const turn = after.filter((s) => s.name === "S2");
    expect(turn.length / 60).toBeCloseTo(0.24, 1);
    expect(turn.every((s) => s.vx === 0)).toBe(true);
    expect(c.g.dir).toBe(-1);
  });
  test("turns the same way round from the west", () => {
    const c = cat();
    for (let i = 0; i < 90; i++) c.drive(1 / 60, { walk: -1 });
    const from = c.trace.length;
    for (let i = 0; i < 60; i++) c.drive(1 / 60, { walk: 1 });
    expect(collapse(c.trace.slice(from).map((s) => s.name)).slice(0, 3)).toEqual(["W2", "S2", "E2"]);
  });
  test("does not turn for a cat that was standing still", () => {
    const c = cat();
    c.g.dir = 1;
    c.drive(1 / 60, { walk: -1 });
    expect(c.trace.map((s) => s.name)).toEqual(["W2"]);
    expect(c.g.dir).toBe(-1);
  });
});

suite("in the air", () => {
  test("moving sideways it leaps and dives on the diagonal frames, the way it flies", () => {
    const c = cat();
    const up = c.drive(1 / 60, { grounded: false, vy: -100, vx: 70 });
    expect([up.name, up.vx]).toEqual(["NE1", null]);
    const down = c.drive(1 / 60, { grounded: false, vy: 100, vx: 70 });
    expect([down.name, down.vx]).toEqual(["SE1", null]);
    expect(c.drive(1 / 60, { grounded: false, vy: -100, vx: -70 }).name).toBe("NW1");
    expect(c.drive(1 / 60, { grounded: false, vy: 100, vx: -70 }).name).toBe("SW1");
    // flying west while it wants east: it faces the way it flies
    expect(c.drive(1 / 60, { grounded: false, vy: 100, vx: -70, walk: 1 }).name).toBe("SW1");
  });
  test("straight up a jump it meant reaches up the wall, and it falls on the frame coming toward you", () => {
    const c = cat();
    c.drive(1 / 60, { jump: 60 }); // the brain asks for the jump while the cat is still on the ground
    expect(c.drive(1 / 60, { grounded: false, vy: -300, vx: 0 }).name).toBe("N1");
    expect(c.drive(1 / 60, { grounded: false, vy: -20, vx: 0 }).name).toBe("N1");
    expect(c.drive(1 / 60, { grounded: false, vy: 100, vx: 0 }).name).toBe("S1");
    expect(c.drive(1 / 60, { grounded: false, vy: 100, vx: 0, walk: -1 }).name).toBe("S1");
    // down again, the next hop is not a leap
    c.drive(1 / 60, {});
    expect(c.drive(1 / 60, { grounded: false, vy: -100, vx: 0 }).name).toBe("alert");
  });
  test("a hop it did not ask for (the one before a drop through the floor) is the alert frame", () => {
    const c = cat();
    expect(c.drive(1 / 60, { grounded: false, vy: -100, vx: 0 }).name).toBe("alert");
    expect(c.drive(1 / 60, { grounded: false, vy: 100, vx: 0 }).name).toBe("S1");
  });
  test("running off onto a floor a few px lower is a step of the run, not a dive", () => {
    const c = cat();
    for (let i = 0; i < 60; i++) c.drive(1 / 60, { walk: 1 });
    const names = [];
    // 2 px down takes about 0.07 s
    for (let i = 0; i < 4; i++) names.push(c.drive(1 / 60, { walk: 1, grounded: false, vy: 15 * (i + 1), vx: 70 }).name);
    expect(names.every((n) => /^E[12]$/.test(n))).toBe(true);
    expect(c.drive(1 / 60, { walk: 1 }).g.phase).toBe("run");
    // a real fall dives once the step is over
    for (let i = 0; i < 8; i++) names.push(c.drive(1 / 60, { walk: 1, grounded: false, vy: 15 * (i + 1), vx: 70 }).name);
    expect(names.at(-1)).toBe("SE1");
  });
  test("a standing cat whose ledge went has a moment before it falls", () => {
    const c = cat();
    expect(c.drive(1 / 60, { grounded: false, vy: 15, vx: 0 }).name).toBe(null);
    for (let i = 0; i < 6; i++) c.drive(1 / 60, { grounded: false, vy: 30 + 15 * i, vx: 0 });
    expect(c.drive(1 / 60, { grounded: false, vy: 150, vx: 0 }).name).toBe("S1");
  });
  test("landing goes back to the run while walk is held, else stands", () => {
    const run = cat();
    for (let i = 0; i < 60; i++) run.drive(1 / 60, { walk: 1 });
    for (let i = 0; i < 10; i++) run.drive(1 / 60, { walk: 1, grounded: false, vy: 50 });
    const landed = run.drive(1 / 60, { walk: 1 });
    expect(landed.g.phase).toBe("run");
    expect(landed.vx).toBeGreaterThan(60);
    const stand = cat();
    for (let i = 0; i < 60; i++) stand.drive(1 / 60, { walk: 1 });
    stand.drive(1 / 60, { walk: 1, grounded: false, vy: 50 });
    expect(stand.drive(1 / 60, { walk: 0 }).g.phase).toBe("still");
  });
});

suite("dust", () => {
  test("dust once off the mark and at the skid", () => {
    const c = cat();
    const mark = 300;
    let skid = false;
    for (let i = 0; i < 60 * 8 && !(skid && c.g.phase === "still"); i++) {
      c.drive(1 / 60, { walk: skid ? 0 : 1, left: mark - c.x });
      if (c.g.phase === "skid") skid = true;
    }
    const batches = c.trace.map((s, i) => ({ ...s, i })).filter((s) => s.dust.length);
    expect(batches).toHaveLength(2);
    const [kick, brake] = batches;
    // the first batch comes as soon as the cat is a sprite pixel off its mark, behind its back foot
    expect(c.trace[kick.i].x - 100).toBeGreaterThanOrEqual(2);
    expect(c.trace[kick.i - 1].x - 100).toBeLessThan(2);
    expect(kick.phase).toBe("run");
    for (const d of kick.dust) expect(d.vx).toBe(-20);
    expect(kick.dust[1].x).toBeCloseTo(kick.x + 14, 6);
    // the second is under the skid, thrown forward from the front foot
    expect(brake.phase).toBe("skid");
    for (const d of brake.dust) expect(d.vx).toBe(20);
    expect(brake.dust[1].x).toBeCloseTo(brake.x + 52, 6);
    expect(Math.abs(brake.x - mark)).toBeLessThan(0.02);
  });
  test("running west throws the dust east, from the cat's back", () => {
    const c = cat();
    let r;
    for (let i = 0; i < 60 && !r?.dust.length; i++) r = c.drive(1 / 60, { walk: -1 });
    expect(r.dust.every((d) => d.vx === 20)).toBe(true);
    expect(r.dust[1].x).toBeCloseTo(c.x + 50, 6);
  });
  test("a batch is three pixels on two heights above the foot line", () => {
    const c = cat();
    let batch = [];
    for (let i = 0; i < 60 && !batch.length; i++) batch = c.drive(1 / 60, { walk: 1 }).dust;
    expect(batch.map((d) => d.y)).toEqual([0, -2, 0]);
    expect(batch.map((d) => d.x - batch[1].x)).toEqual([-4, 0, 4]);
  });
});
