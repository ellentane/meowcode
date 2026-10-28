// One cat, several windows (meow-pet/runtime.js, house.js, brain.js): walking off an edge into the
// neighboring window, the pull toward a window waiting for you, arriving through the door, and the
// traces left behind. Two runtimes share a house and a fake clock; their windows come from the
// recorded two-kitty Hyprland layout. Imports the generated tree (MEOWCODE_SRC=...).
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/runtime.js`) && fs.existsSync(`${SRC}/meow-pet/hypr.js`);
const suite = present ? describe : describe.skip;
const { startCat } = present ? await import(`${SRC}/meow-pet/runtime.js`) : {};
const { createSenseHub } = present ? await import(`${SRC}/meow-pet/senses.js`) : {};
const { createHouse } = present ? await import(`${SRC}/meow-pet/house.js`) : {};

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/hypr-clients-two-kitty.json", import.meta.url), "utf8"));
const COLUMNS = 127, ROWS = 73; // cells of 10 x 21.1 px in the recorded windows

function fakeTime(start = 1_800_000_000_000) {
  let now = start;
  const timers = [];
  const schedule = (fn, ms) => {
    const t = { at: now + ms, fn, live: true };
    timers.push(t);
    return () => {
      t.live = false;
    };
  };
  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.live = false;
      now = due.at;
      due.fn();
    }
    now = end;
  };
  return { now: () => now, schedule, advance };
}

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const running = [];
afterEach(() => {
  while (running.length) running.pop().stop();
});

// two sessions on one machine: a in the left window, b in the right one (or none with hypr: false)
function pair({ hypr = true, clients = fixture, focus = "a", mode = "lively", known = true } = {}) {
  const clock = fakeTime();
  const env = { XDG_RUNTIME_DIR: tmp("cross-run-"), CLAUDE_CONFIG_DIR: tmp("cross-cfg-") };
  const make = (i) => {
    const hub = createSenseHub();
    const rt = startCat({
      env,
      interactive: true,
      config: { meowCat: mode },
      seed: 1,
      hub,
      hypr: hypr ? { window: () => clients[i], clients: () => clients } : null,
      ...clock,
    });
    running.push(rt);
    rt.setScreen({ columns: COLUMNS, rows: ROWS, renderer: "default", reducedMotion: false });
    rt.setWorld({ width: COLUMNS, height: 4, platforms: [{ x0: 0, x1: COLUMNS - 1, y: 3 }], props: [], prompt: { x: 8 } });
    return { rt, hub };
  };
  const a = make(0);
  clock.advance(100);
  const b = make(1);
  a.hub.feed({ type: "focus", focused: focus === "a" || focus === "both", known });
  b.hub.feed({ type: "focus", focused: focus === "b" || focus === "both", known });
  clock.advance(2100);
  return { a, b, clock, env };
}

suite("crossing over", () => {
  test("a window waiting for you pulls the cat there, and it waits by that prompt", () => {
    const { a, b, clock } = pair();
    expect(a.rt.status().holding).toBe(true);
    b.hub.feed({ type: "status", status: "waiting", blockedOn: "permission" });
    for (let t = 0; t < 40 && !b.rt.status().holding; t++) clock.advance(500);
    expect(b.rt.status().holding).toBe(true);
    expect(a.rt.status().holding).toBe(false);
    clock.advance(6000);
    expect(b.rt.status().behavior).toBe("attend");
    expect(b.rt.render()).not.toBe(null);
  });
  test("walking off an edge with a neighbor hands the cat over; it walks in from that side", () => {
    const { a, b, clock } = pair();
    b.hub.feed({ type: "status", status: "waiting", blockedOn: "permission" });
    let entered = null;
    b.rt.subscribe(() => {
      const r = b.rt.render();
      if (r && entered === null) entered = r.x;
    });
    for (let t = 0; t < 40 && !b.rt.status().holding; t++) clock.advance(500);
    clock.advance(300);
    expect(entered).not.toBe(null);
    expect(entered).toBeLessThan(4); // at its left edge, coming in
  });
  test("an edge with no neighbor is a wall", () => {
    const apart = fixture.map((c, i) => (i === 1 ? { ...c, workspace: { id: 5, name: "5" } } : c));
    const { a, b, clock } = pair({ clients: apart });
    b.hub.feed({ type: "status", status: "waiting", blockedOn: "permission" });
    clock.advance(15_000);
    expect(a.rt.status().holding).toBe(true);
    expect(a.rt.render().x).toBeLessThanOrEqual(COLUMNS - 9);
  });
  test("the holder flushes pet.json before the handoff", () => {
    const { a, b, clock } = pair();
    a.rt.interact("pet");
    clock.advance(500);
    b.hub.feed({ type: "status", status: "waiting", blockedOn: "permission" });
    for (let t = 0; t < 40 && !b.rt.status().holding; t++) clock.advance(500);
    expect(b.rt.status().inner.counts.pets).toBe(1);
  });
  test("the window it left shows traces toward the edge for a minute", () => {
    const { a, b, clock } = pair();
    b.hub.feed({ type: "status", status: "waiting", blockedOn: "permission" });
    for (let t = 0; t < 40 && !b.rt.status().holding; t++) clock.advance(500);
    expect(a.rt.traces()).toMatchObject({ side: "right" });
    clock.advance(61_000);
    expect(a.rt.traces()).toBe(null);
  });
});

suite("through the door", () => {
  test("a window it can't walk to gets it through the door after 3 s of focus", () => {
    const { a, b, clock } = pair({ hypr: false, focus: "b" });
    expect(a.rt.status().holding || b.rt.status().holding).toBe(true);
    clock.advance(6000);
    expect(b.rt.status().holding).toBe(true);
    expect(a.rt.status().holding).toBe(false);
    expect(a.rt.traces()).toMatchObject({ side: null });
  });
  test("a neighbor it can walk to is not taken through the door", () => {
    const { a, b, clock } = pair({ focus: "b" });
    clock.advance(4000);
    // a still has it, or it walked over: never both, never through the door
    expect(a.rt.status().holding !== b.rt.status().holding).toBe(true);
    if (b.rt.status().holding) expect(a.rt.traces()).toMatchObject({ side: "right" });
  });
});

suite("final review", () => {
  test("C1: sessions that never learned their focus never fight over the cat", () => {
    const { a, b, clock, env } = pair({ hypr: false, focus: "both", known: false });
    const cat = path.join(env.XDG_RUNTIME_DIR, "meowcode", "house", "cat.json");
    const holders = new Set();
    for (let i = 0; i < 40; i++) {
      clock.advance(250);
      expect(a.rt.status().holding && b.rt.status().holding).toBe(false);
      holders.add(JSON.parse(fs.readFileSync(cat, "utf8")).holder);
    }
    expect(holders.size).toBe(1);
  });
  test("I2: the cat comes through the door with everything it felt a moment ago", () => {
    const { a, b, clock } = pair({ hypr: false });
    for (let i = 0; i < 5; i++) a.rt.interact("pet");
    clock.advance(1000);
    a.hub.feed({ type: "focus", focused: false });
    b.hub.feed({ type: "focus", focused: true });
    clock.advance(8000);
    expect(b.rt.status().holding).toBe(true);
    expect(b.rt.status().inner.counts.pets).toBe(5);
    expect(b.rt.status().inner.bond).toBeCloseTo(0.05, 5);
  });
  test("I1: a neighbor the cat won't walk to (calm mode) still gets it through the door", () => {
    const { a, b, clock } = pair({ mode: "calm" });
    a.hub.feed({ type: "focus", focused: false });
    b.hub.feed({ type: "focus", focused: true });
    clock.advance(20_000);
    expect(b.rt.status().holding).toBe(true);
  });
  test("I1: a hidden holder (/cat off) lets the cat go to the window you look at", () => {
    const { a, b, clock } = pair();
    a.rt.interact("off");
    a.hub.feed({ type: "focus", focused: false });
    b.hub.feed({ type: "focus", focused: true });
    clock.advance(20_000);
    expect(b.rt.status().holding).toBe(true);
  });
});

suite("the handoff record", () => {
  test("handoff names the receiver and the side it enters from, once", () => {
    const dir = path.join(tmp("cross-house-"), "house");
    const ha = createHouse({ dir, id: "a", now: 0 }), hb = createHouse({ dir, id: "b", now: 0 });
    ha.beat(0, {});
    hb.beat(0, {});
    ha.handoff(100, { to: "b", side: "right", y_px: 851, vx: 5, behavior: "visit" });
    expect(hb.holds(100)).toBe(true);
    expect(hb.takeHandoff(100)).toMatchObject({ from: "a", side: "left", y_px: 851, vx: 5, behavior: "visit" });
    expect(hb.takeHandoff(100)).toBe(null);
    expect(ha.takeHandoff(100)).toBe(null);
  });
});
