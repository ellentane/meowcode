// The cat's runtime (meow-pet/runtime.js, settings.js): the clock it ticks on, the house, saving,
// and failing quietly. Time is faked through the injected `now` and `schedule`. Imports the
// generated tree (MEOWCODE_SRC=<the customized tree>).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/runtime.js`);
const suite = present ? describe : describe.skip;
const { startCat, runtimeSlot } = present ? await import(`${SRC}/meow-pet/runtime.js`) : {};
const { catMode } = present ? await import(`${SRC}/meow-pet/settings.js`) : {};
const { emit, subscribe, createSenseHub } = present ? await import(`${SRC}/meow-pet/senses.js`) : {};

function fakeTime(start = 1_000_000) {
  let now = start;
  const timers = [];
  const delays = [];
  const schedule = (fn, ms) => {
    const t = { at: now + ms, fn, live: true };
    timers.push(t);
    delays.push(ms);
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
  return { now: () => now, schedule, advance, delays };
}

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const running = [];
function start(opts) {
  const rt = startCat({ interactive: true, seed: 1, ...opts });
  if (rt) running.push(rt);
  return rt;
}
// the sense hub is shared by the whole test run: start each test from a quiet session
const quiet = () => {
  for (const e of [{ type: "focus", focused: true }, { type: "status", status: "idle", blockedOn: null }, { type: "streaming", on: false }, { type: "typing", length: null }])
    emit(e);
};
beforeEach(() => {
  const off = subscribe(() => {});
  quiet();
  off();
});
afterEach(() => {
  while (running.length) running.pop().stop();
});
const envFor = (run = tmp("meow-run-")) => ({ XDG_RUNTIME_DIR: run, CLAUDE_CONFIG_DIR: tmp("meow-cfg-"), HOME: "/nonexistent" });
const petFile = (env) => path.join(env.CLAUDE_CONFIG_DIR, "meowcode", "pet.json");

suite("catMode", () => {
  test("the config key, with adaptive by default and MEOWCODE_CAT=off winning", () => {
    expect(catMode({}, {})).toBe("adaptive");
    expect(catMode({}, { meowCat: "lively" })).toBe("lively");
    expect(catMode({}, { meowCat: "calm" })).toBe("calm");
    expect(catMode({}, { meowCat: "off" })).toBe("off");
    expect(catMode({}, { meowCat: "bogus" })).toBe("adaptive");
    expect(catMode({ MEOWCODE_CAT: "off" }, { meowCat: "lively" })).toBe("off");
    expect(catMode({}, null)).toBe("adaptive");
  });
});

suite("startCat", () => {
  test("off and non-interactive start nothing", () => {
    expect(startCat({ env: { MEOWCODE_CAT: "off" }, interactive: true, config: {} })).toBe(null);
    expect(startCat({ env: {}, interactive: false, config: {} })).toBe(null);
    expect(startCat({ env: {}, interactive: true, config: { meowCat: "off" } })).toBe(null);
  });
  test("ticks 4 Hz moving (a tick per frame), 3 Hz resting, only heartbeats while unfocused", () => {
    const clock = fakeTime();
    const env = envFor();
    start({ env, config: { meowCat: "lively" }, ...clock });
    clock.advance(2000);
    emit({ type: "status", status: "working", blockedOn: null });
    clock.advance(30_000);
    expect(clock.delays).toContain(250);
    expect(clock.delays).toContain(333);
    // 100 ms only as the answer to an event (a poke), never as the moving rate
    expect(clock.delays.filter((d) => d === 100).length).toBeLessThan(5);
    emit({ type: "focus", focused: false });
    clock.advance(500);
    clock.delays.length = 0;
    clock.advance(10_000);
    expect(clock.delays.length).toBeGreaterThan(0);
    expect(clock.delays.every((d) => d === 2000)).toBe(true);
    emit({ type: "focus", focused: true });
    clock.advance(1000);
    expect(clock.delays.some((d) => d === 100 || d === 250 || d === 333)).toBe(true);
  });
  test("one window holds the cat; the other renders nothing but keeps beating", () => {
    const clock = fakeTime();
    const run = tmp("meow-run-");
    const a = start({ env: envFor(run), config: {}, hub: createSenseHub(), ...clock });
    clock.advance(100);
    const hubB = createSenseHub();
    const b = start({ env: envFor(run), config: {}, hub: hubB, ...clock });
    hubB.feed({ type: "focus", focused: false });
    clock.advance(8000);
    expect(a.render()).not.toBe(null);
    expect(b.render()).toBe(null);
    expect(fs.readdirSync(path.join(run, "meowcode", "house")).filter((f) => f !== "cat.json" && f.endsWith(".json"))).toHaveLength(2);
  });
  test("saves every 60 s and on stop, only while holding", () => {
    const clock = fakeTime();
    const run = tmp("meow-run-");
    const envA = envFor(run), envB = envFor(run);
    const hubA = createSenseHub(), hubB = createSenseHub();
    const a = start({ env: envA, config: {}, hub: hubA, ...clock });
    clock.advance(100);
    const b = start({ env: envB, config: {}, hub: hubB, ...clock });
    hubB.feed({ type: "focus", focused: false }); // only one window has focus
    clock.advance(30_000);
    expect(fs.existsSync(petFile(envA))).toBe(false);
    clock.advance(31_000);
    expect(fs.existsSync(petFile(envA))).toBe(true);
    const saved = JSON.parse(fs.readFileSync(petFile(envA), "utf8"));
    expect(saved.lastSeen).toBeGreaterThanOrEqual(1_060_000);
    b.stop();
    a.stop();
    expect(fs.existsSync(petFile(envB))).toBe(false);
  });
  test("with no runtime dir each session keeps its own cat", () => {
    const clock = fakeTime();
    const rt = start({ env: { CLAUDE_CONFIG_DIR: tmp("meow-cfg-") }, config: {}, ...clock });
    clock.advance(1000);
    expect(rt.render()).not.toBe(null);
  });
  test("an exception inside the brain stops the cat for the session, not the caller", () => {
    const clock = fakeTime();
    const rt = start({ env: envFor(), config: {}, ...clock, step: () => { throw new Error("boom"); } });
    let heard = 0;
    rt.subscribe(() => heard++);
    expect(() => clock.advance(2000)).not.toThrow();
    expect(rt.render()).toBe(null);
    expect(heard).toBeGreaterThan(0);
    expect(() => rt.interact("pet")).not.toThrow();
    expect(() => rt.setWorld({ width: 80, height: 4, platforms: [], props: [] })).not.toThrow();
  });
  test("script mode replays events at their times", () => {
    const clock = fakeTime();
    const dir = tmp("meow-script-");
    const script = path.join(dir, "cat.jsonl");
    fs.writeFileSync(script, [
      { at: 0, event: { type: "status", status: "working", blockedOn: null } },
      { at: 2000, event: { type: "tool", phase: "end", name: "Bash", ok: false } },
    ].map((l) => JSON.stringify(l)).join("\n"));
    const env = { ...envFor(), MEOWCODE_CAT_SCRIPT: script };
    const rt = start({ env, config: {}, ...clock });
    clock.advance(1900);
    expect(rt.status().behavior).not.toBe("startle");
    clock.advance(400);
    expect(rt.status().behavior).toBe("startle");
    rt.stop();
    expect(fs.existsSync(petFile(env))).toBe(false);
  });
  test("/cat name is kept and saved", () => {
    const clock = fakeTime();
    const env = envFor();
    const rt = start({ env, config: {}, ...clock });
    clock.advance(500);
    rt.interact("name", { name: "Mochi" });
    expect(rt.status().inner.name).toBe("Mochi");
    expect(JSON.parse(fs.readFileSync(petFile(env), "utf8")).name).toBe("Mochi");
  });
  test("off and on hide it for this session only", () => {
    const clock = fakeTime();
    const rt = start({ env: envFor(), config: {}, ...clock });
    clock.advance(500);
    rt.interact("off");
    expect(rt.render()).toBe(null);
    rt.interact("on");
    clock.advance(500);
    expect(rt.render()).not.toBe(null);
  });
  test("turning the cat off in /config hides it within a heartbeat, and on brings it back", () => {
    const clock = fakeTime();
    const cfg = { meowCat: "adaptive" };
    const rt = start({ env: envFor(), config: () => cfg, ...clock });
    clock.advance(500);
    expect(rt.render()).not.toBe(null);
    cfg.meowCat = "off";
    clock.advance(2100);
    expect(rt.render()).toBe(null);
    expect(rt.status().mode).toBe("off");
    cfg.meowCat = "lively";
    clock.advance(2500);
    expect(rt.render()).not.toBe(null);
    expect(rt.status().mode).toBe("lively");
  });
  test("a sleeping cat ticks at the resting rate though its z fades", () => {
    const clock = fakeTime();
    const rt = start({ env: envFor(), config: {}, ...clock });
    clock.advance(500);
    rt.interact("nap");
    clock.advance(5000);
    expect(rt.status().behavior).toBe("sleep");
    clock.delays.length = 0;
    clock.advance(10_000);
    expect(clock.delays.filter((d) => d !== 2000).every((d) => d === 333)).toBe(true);
  });
  test("a fading effect doesn't redraw the view every tick", () => {
    const clock = fakeTime();
    const rt = start({ env: envFor(), config: {}, ...clock });
    clock.advance(500);
    rt.interact("nap");
    clock.advance(5000);
    expect(rt.status().behavior).toBe("sleep");
    let draws = 0;
    rt.subscribe(() => draws++);
    clock.advance(5000);
    // z appears and goes every 2.5 s: a handful of changes, not 15 a second
    expect(draws).toBeLessThanOrEqual(6);
  });
  test("never redraws more than 4 times a second, even running", () => {
    const clock = fakeTime();
    const rt = start({ env: envFor(), config: { meowCat: "lively" }, ...clock });
    clock.advance(500);
    rt.interact("play"); // it runs after the yarn
    const at = [];
    rt.subscribe(() => at.push(clock.now()));
    clock.advance(10_000);
    expect(at.length).toBeGreaterThan(5);
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(250);
  });
  test("Review I2: /cat come doesn't add heartbeats", () => {
    const clock = fakeTime();
    const run = tmp("meow-run-");
    start({ env: envFor(run), config: {}, hub: createSenseHub(), ...clock });
    clock.advance(500);
    const hubB = createSenseHub();
    const b = start({ env: envFor(run), config: {}, hub: hubB, ...clock });
    hubB.feed({ type: "focus", focused: false });
    clock.advance(500);
    b.interact("come"); // through the door: b takes it
    b.interact("come");
    clock.delays.length = 0;
    clock.advance(20_000);
    // two sessions, a beat every 2 s each
    expect(clock.delays.filter((d) => d === 2000).length).toBeLessThanOrEqual(22);
  });
  test("coming back after ten minutes away: it greets you", () => {
    const clock = fakeTime();
    const rt = start({ env: envFor(), config: {}, ...clock });
    clock.advance(500);
    emit({ type: "focus", focused: false });
    clock.advance(11 * 60 * 1000);
    emit({ type: "focus", focused: true });
    clock.advance(500);
    expect(rt.status().behavior).toBe("greet");
  });
  test("time since lastSeen is applied when the cat is loaded", () => {
    const clock = fakeTime(1_800_000_000_000);
    const env = envFor();
    fs.mkdirSync(path.dirname(petFile(env)), { recursive: true });
    fs.writeFileSync(petFile(env), JSON.stringify({ v: 1, name: "Mochi", energy: 0.1, mood: 0.2, lastSeen: clock.now() - 2 * 3600 * 1000 }));
    const rt = start({ env, config: {}, ...clock });
    clock.advance(500);
    expect(rt.status().inner.energy).toBeCloseTo(1, 3);
  });
});

suite("the session's runtime", () => {
  test("Review I3: a cat that was off in /config starts once it is turned on", () => {
    let t = 0, on = false, starts = 0;
    const slot = runtimeSlot(() => (starts++, on ? { id: "rt" } : null), () => t);
    expect(slot.get()).toBe(null);
    t = 500;
    expect(slot.get()).toBe(null);
    expect(starts).toBe(1); // asked again only after a while
    on = true;
    t = 2500;
    expect(slot.get()).toEqual({ id: "rt" });
    t = 9000;
    expect(slot.get()).toEqual({ id: "rt" });
    expect(starts).toBe(2);
  });
  test("off for this run (MEOWCODE_CAT=off, not a terminal) is never asked again", () => {
    let starts = 0;
    const slot = runtimeSlot(() => (starts++, null), () => 0, { never: true });
    slot.get();
    slot.get();
    expect(starts).toBe(1);
  });
});
