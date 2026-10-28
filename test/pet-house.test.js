// The house (meow-pet/house.js): every live session on the machine registers itself, and exactly
// one of them holds the cat. Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/house.js`);
const suite = present ? describe : describe.skip;
const { houseDir, createHouse } = present ? await import(`${SRC}/meow-pet/house.js`) : {};

const info = { columns: 120, rows: 40, renderer: "default", focused: false, waiting: false, title: "proj" };
let dir;
beforeEach(() => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "meow-house-")), "house");
});

// mulberry32, so the random walk is the same every run
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

suite("the house", () => {
  test("the first session to beat holds the cat; a second does not", () => {
    const a = createHouse({ dir, id: "a", now: 0 }), b = createHouse({ dir, id: "b", now: 0 });
    b.beat(0, info);
    a.beat(0, info);
    expect(b.holds(0)).toBe(true);
    expect(a.holds(0)).toBe(false);
    expect(a.holder(0)).toBe("b");
  });
  test("a beat writes the session's file with its info and heartbeat", () => {
    const a = createHouse({ dir, id: "a", now: 0 });
    a.beat(500, { ...info, focused: true });
    const f = JSON.parse(fs.readFileSync(path.join(dir, "a.json"), "utf8"));
    expect(f).toMatchObject({ id: "a", pid: process.pid, window: null, columns: 120, rows: 40, cellPx: null, renderer: "default", focused: true, waiting: false, lastFocusAt: 500, heartbeat: 500, title: "proj" });
  });
  test("a holder silent for 6 s is replaced by the most recently focused session", () => {
    const a = createHouse({ dir, id: "a", now: 0 }), b = createHouse({ dir, id: "b", now: 0 }), c = createHouse({ dir, id: "c", now: 0 });
    a.beat(0, info);
    for (let t = 1000; t <= 8000; t += 1000) {
      b.beat(t, { ...info, focused: t === 1000 });
      c.beat(t, { ...info, focused: t === 3000 });
      if (t <= 6000) expect(a.holds(t)).toBe(true);
    }
    expect(c.holds(8000)).toBe(true);
    expect(b.holds(8000)).toBe(false);
    expect(a.holds(8000)).toBe(false);
  });
  test("sessions() lists only the live ones", () => {
    const a = createHouse({ dir, id: "a", now: 0 }), b = createHouse({ dir, id: "b", now: 0 });
    a.beat(0, info);
    b.beat(5000, info);
    expect(b.sessions(5000).map((s) => s.id).sort()).toEqual(["a", "b"]);
    expect(b.sessions(7000).map((s) => s.id)).toEqual(["b"]);
  });
  test("leaving hands the cat to the session left", () => {
    const a = createHouse({ dir, id: "a", now: 0 }), b = createHouse({ dir, id: "b", now: 0 });
    a.beat(0, info);
    b.beat(0, info);
    a.leave();
    expect(fs.existsSync(path.join(dir, "a.json"))).toBe(false);
    expect(b.holds(100)).toBe(true);
  });
  test("a forced claim takes the cat from a live holder", () => {
    const a = createHouse({ dir, id: "a", now: 0 }), b = createHouse({ dir, id: "b", now: 0 });
    a.beat(0, info);
    b.beat(0, info);
    expect(b.claim(100)).toBe(false);
    expect(b.claim(100, { force: true })).toBe(true);
    expect(b.holds(100)).toBe(true);
    expect(a.holds(100)).toBe(false);
  });
  test("release passes the cat on", () => {
    const a = createHouse({ dir, id: "a", now: 0 }), b = createHouse({ dir, id: "b", now: 0 });
    a.beat(0, info);
    b.beat(0, info);
    a.release(100);
    expect(b.holds(100)).toBe(true);
  });
  test("Review Focus 3: simultaneous claims leave exactly one holder", () => {
    const hs = ["a", "b", "c", "d"].map((id) => createHouse({ dir, id, now: 0 }));
    hs.forEach((h) => h.beat(0, info));
    const won = hs.map((h) => h.claim(0));
    expect(won.filter(Boolean)).toHaveLength(1);
    expect(new Set(hs.map((h) => h.holder(0))).size).toBe(1);
  });
  test("claims with no holder yet: still exactly one", () => {
    const hs = ["a", "b", "c", "d"].map((id) => createHouse({ dir, id, now: 0 }));
    const won = hs.map((h) => h.claim(0));
    expect(won.filter(Boolean)).toHaveLength(1);
  });
  test("a stale lock left by a crash does not block claims", () => {
    const a = createHouse({ dir, id: "a", now: 0 });
    fs.writeFileSync(path.join(dir, "cat.lock"), "");
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(path.join(dir, "cat.lock"), old, old);
    expect(a.claim(0)).toBe(true);
  });
  test("random joins, leaves and crashes never produce two holders", () => {
    const random = rng(42);
    const ids = ["a", "b", "c", "d", "e"];
    const houses = {};
    const crashed = new Set();
    let now = 0;
    for (let step = 0; step < 200; step++) {
      now += Math.floor(random() * 1500);
      const id = ids[Math.floor(random() * ids.length)];
      const r = random();
      if (!houses[id] && r < 0.6) {
        houses[id] = createHouse({ dir, id, now });
        crashed.delete(id);
      } else if (houses[id] && r < 0.1) {
        houses[id].leave();
        delete houses[id];
      } else if (houses[id] && r < 0.2) crashed.add(id);
      for (const [hid, h] of Object.entries(houses)) if (!crashed.has(hid)) h.beat(now, { ...info, focused: random() < 0.3 });
      const live = Object.values(houses)[0]?.sessions(now) ?? [];
      const holders = Object.values(houses).filter((h) => h.holds(now));
      expect(holders.length).toBeLessThanOrEqual(1);
      if (live.length > 0) expect(holders.length).toBe(1);
      for (const [hid, h] of Object.entries(houses)) if (crashed.has(hid) && now - 6000 > 0 && !live.some((s) => s.id === hid)) expect(h.holds(now)).toBe(false);
    }
  });
  test("after the machine sleeps, the holder keeps the cat whoever wakes first", () => {
    const a = createHouse({ dir, id: "a", now: 0 }), b = createHouse({ dir, id: "b", now: 0 });
    a.beat(0, info);
    b.beat(0, { ...info, focused: true });
    b.beat(60_000, info); // b's timer fires first after the wake
    a.beat(60_000, info);
    expect(a.holds(60_000)).toBe(true);
    expect(b.holds(60_000)).toBe(false);
  });
  test("a house dir wiped under running sessions is made again", () => {
    const a = createHouse({ dir, id: "a", now: 0 });
    a.beat(0, info);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(() => a.beat(2000, info)).not.toThrow();
    expect(a.holds(2000)).toBe(true);
    expect(a.claim(2000)).toBe(true);
  });
  test("a heartbeat from the future (the clock stepped back) is not alive", () => {
    const a = createHouse({ dir, id: "a", now: 0 });
    a.beat(0, info);
    fs.writeFileSync(path.join(dir, "z.json"), JSON.stringify({ id: "z", heartbeat: 60_000, lastFocusAt: 60_000 }));
    expect(a.sessions(0).map((s) => s.id)).toEqual(["a"]);
  });
  test("files of sessions dead a minute are cleared away", () => {
    const b = createHouse({ dir, id: "b", now: 0 });
    b.beat(0, info);
    const a = createHouse({ dir, id: "a", now: 70_000 });
    a.beat(70_000, info);
    expect(fs.existsSync(path.join(dir, "b.json"))).toBe(false);
  });
  test("a damaged file counts as absent", () => {
    const a = createHouse({ dir, id: "a", now: 0 });
    a.beat(0, info);
    fs.writeFileSync(path.join(dir, "b.json"), "{oops");
    fs.writeFileSync(path.join(dir, "cat.json"), "{oops");
    expect(a.sessions(0).map((s) => s.id)).toEqual(["a"]);
    expect(a.holds(0)).toBe(true);
  });
});

suite("houseDir", () => {
  test("no runtime dir means no house", () => {
    expect(houseDir({})).toBe(null);
    expect(houseDir({ XDG_RUNTIME_DIR: "/nonexistent/run" })).toBe(null);
  });
  test("the house lives under the runtime dir", () => {
    const run = fs.mkdtempSync(path.join(os.tmpdir(), "meow-run-"));
    expect(houseDir({ XDG_RUNTIME_DIR: run })).toBe(path.join(run, "meowcode", "house"));
  });
});
