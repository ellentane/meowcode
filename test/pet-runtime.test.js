// The session's cat facade (meow-pet/runtime.js, settings.js): each session is a view of the one
// cat over a socket (view-link.js); the first to start runs the keeper. Real sockets on a unique
// abstract name per test; time is real unless a test fakes it through `now` and `schedule`.
// Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/runtime.js`) && fs.existsSync(`${SRC}/meow-pet/view-link.js`);
const suite = present ? describe : describe.skip;
const { startCat, runtimeSlot } = present ? await import(`${SRC}/meow-pet/runtime.js`) : {};
const { catMode } = present ? await import(`${SRC}/meow-pet/settings.js`) : {};
const { createSenseHub } = present ? await import(`${SRC}/meow-pet/senses.js`) : {};
const { connectCat } = present ? await import(`${SRC}/meow-pet/view-link.js`) : {};
const { startKeeper } = present ? await import(`${SRC}/meow-pet/keeper.js`) : {};
const { stepBody } = present ? await import(`${SRC}/meow-pet/body.js`) : {};

const CELL = { w: 10, h: 20 };
const SCREEN = { columns: 126, rows: 77, renderer: "default", reducedMotion: false, cell: CELL };
// what the renderer finds in the window: no ledges, the prompt near the left
const LEDGES = { ledges: [], keepOut: [], prompt: { col: 8 } };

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
  // fake time passing in steps, the sockets carrying what each step sent
  const pass = async (ms, by = 50) => {
    for (let t = 0; t < ms; t += by) {
      advance(Math.min(by, ms - t));
      await sleep(3);
    }
  };
  return { now: () => now, schedule, advance, pass };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 1000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(2);
  }
}

const dirs = [];
const running = [];
const tmp = (p) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (running.length) running.pop().stop();
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});
const envFor = () => ({ XDG_RUNTIME_DIR: tmp("meow-run-"), CLAUDE_CONFIG_DIR: tmp("meow-cfg-"), HOME: "/nonexistent" });
const petFile = (env) => path.join(env.CLAUDE_CONFIG_DIR, "meowcode", "pet.json");
const uniqueName = () => `\0meow-runtime-test-${process.pid}-${Math.random().toString(36).slice(2)}`;

const drawn = (s) => ({ x: Math.round(s.body.x), y: Math.round(s.body.y), name: "idle", edits: {}, rise: 0, pose: "stand", facing: s.body.facing, effects: [], props: [], dust: [] });
const faller = (state, dt) => {
  const s = { ...state, body: stepBody(state.body, dt, state.world, { walk: 0 }) };
  return { state: s, behavior: "sit", render: drawn(s) };
};

// a session: its own sense hub, the window of SCREEN with LEDGES
function session(opts) {
  const hub = opts.hub ?? createSenseHub();
  const rt = startCat({ interactive: true, config: {}, hypr: null, seed: 1, step: faller, hub, ...opts });
  if (!rt) return null;
  running.push(rt);
  rt.setScreen(SCREEN);
  rt.setLedges(LEDGES);
  return { rt, hub };
}

// a keeper the test watches, run by a link that is no window
async function watchedKeeper(name, env, opts = {}) {
  let keeper = null;
  const l = connectCat({ env, id: "keeper", path: name, startKeeper: (o) => (keeper = startKeeper({ seed: 1, mode: () => "lively", step: faller, ...o, ...opts })) });
  running.push(l);
  await until(() => keeper);
  return { keeper, link: l };
}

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

  test("render is the cat only in its own window", async () => {
    const env = envFor();
    const socket = uniqueName();
    const a = session({ env, socket });
    await until(() => a.rt.render());
    const b = session({ env, socket });
    b.hub.feed({ type: "focus", focused: false });
    await until(() => b.rt.status().room);
    const cat = a.rt.render();
    expect(b.rt.render()).toBe(null);
    expect(b.rt.status().room.id).toBe(cat.room);
    const grid = a.rt.grid();
    expect(grid).toMatchObject({ cols: 126, rows: 77, cell: CELL });
    expect(cat.y).toBe(grid.y + 77 * CELL.h); // on the window's floor
  });

  test("traces and status: /cat come brings it through the door, the prints stay behind", async () => {
    const env = envFor();
    const socket = uniqueName();
    const a = session({ env, socket });
    await until(() => a.rt.render());
    const b = session({ env, socket });
    b.hub.feed({ type: "focus", focused: false });
    await until(() => b.rt.status().room);
    const from = a.rt.render().room;
    expect(a.rt.status()).toMatchObject({ holding: true, room: { id: from, title: path.basename(process.cwd()) } });
    expect(b.rt.status().holding).toBe(false);
    expect(a.rt.traces()).toBe(null);
    expect(b.rt.interact("pet")).toBe(false); // not in this window
    expect(b.rt.interact("come")).toBe(true);
    await until(() => b.rt.render());
    expect(a.rt.render()).toBe(null);
    expect(b.rt.status().holding).toBe(true);
    await until(() => a.rt.traces());
    expect(a.rt.traces()).toMatchObject({ room: from, side: null, title: path.basename(process.cwd()) });
    expect(b.rt.traces()).toBe(null);
  });

  test("the cell pointer reaches the brain in the room's pixels", async () => {
    const heard = [];
    const listener = (state, dt, senses) => {
      heard.push(...senses.moments);
      return faller(state, dt);
    };
    const a = session({ env: envFor(), socket: uniqueName(), step: listener });
    await until(() => a.rt.render());
    expect(a.rt.interact("spot", { x: 10, y: 75 })).toBe(true);
    await until(() => heard.some((m) => m.action === "spot"));
    // the feet go on the line under row 75
    expect(heard.find((m) => m.action === "spot")).toEqual({ type: "interact", action: "spot", x: 105, y: 76 * CELL.h });
  });

  test("/cat name is kept and saved", async () => {
    const env = envFor();
    const a = session({ env, socket: uniqueName() });
    await until(() => a.rt.render());
    expect(a.rt.interact("name", { name: "Mochi" })).toBe(true);
    await until(() => a.rt.status().inner.name === "Mochi");
    expect(JSON.parse(fs.readFileSync(petFile(env), "utf8")).name).toBe("Mochi");
  });

  test("off and on hide it for this window only", async () => {
    const env = envFor();
    const socket = uniqueName();
    const { keeper } = await watchedKeeper(socket, env);
    const a = session({ env, socket });
    await until(() => a.rt.render());
    a.rt.interact("off");
    expect(a.rt.render()).toBe(null);
    await until(() => keeper.views().find((v) => v.id !== "keeper")?.room === false);
    a.rt.interact("on");
    await until(() => keeper.views().find((v) => v.id !== "keeper")?.room === true);
    await until(() => a.rt.render());
  });

  test("on in a view that never sent ledges sends none, rather than an empty window", async () => {
    const socket = uniqueName();
    const heard = [];
    const server = net.createServer((c) => {
      let buf = "";
      c.on("data", (d) => {
        buf += d;
        for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) heard.push(JSON.parse(buf.slice(0, i)));
      });
    });
    await new Promise((r) => server.listen(socket, r));
    try {
      const rt = startCat({ env: envFor(), socket, interactive: true, config: {}, hypr: null, seed: 1, step: faller, hub: createSenseHub() });
      running.push(rt);
      rt.setScreen(SCREEN);
      await until(() => heard.some((m) => m.type === "hello"));
      rt.interact("off");
      await until(() => heard.some((m) => m.type === "ledges" && m.ledges === null));
      rt.interact("on");
      await sleep(50);
      expect(heard.filter((m) => m.type === "ledges")).toHaveLength(1);
      // the first scan after that brings the window back as the view found it
      rt.setLedges(LEDGES);
      await until(() => heard.filter((m) => m.type === "ledges").length === 2);
      expect(heard.filter((m) => m.type === "ledges").at(-1).ledges).toEqual([]);
    } finally {
      server.close();
    }
  });

  test("Final review I6: what /cat prints of the keeper's status is stripped of escape sequences", async () => {
    const socket = uniqueName();
    const server = net.createServer((c) => {
      c.on("data", () => {});
      const inner = { mood: 0.5, energy: 0.5, bond: 0.5, name: "\x1b]0;pwned\x07Mo\x1b[31mchi" };
      c.write(`${JSON.stringify({ type: "status", holding: true, behavior: "sit", inner, mode: "adaptive", room: { id: "x", title: "\x1b[2Jproj\x1b[0m\u0007" } })}\n`);
      c.write(`${JSON.stringify({ type: "trace", room: "nobody", side: null, at: 0, title: "\x1b[2J", name: "\x1b[1m" })}\n`);
    });
    await new Promise((r) => server.listen(socket, r));
    try {
      const rt = startCat({ env: envFor(), socket, interactive: true, config: {}, hypr: null, seed: 1, step: faller, hub: createSenseHub() });
      running.push(rt);
      rt.setScreen(SCREEN);
      await until(() => rt.status().room);
      const st = rt.status();
      expect(st.inner.name).toBe("Mochi");
      expect(st.room).toEqual({ id: "x", title: "proj" });
      expect(JSON.stringify(st)).not.toMatch(/\\u001b|\\u0007/);
    } finally {
      server.close();
    }
  });

  test("Final review M1: a view that loses its keeper draws nothing until a keeper sends the cat again", async () => {
    const socket = uniqueName();
    let connections = 0;
    const server = net.createServer((c) => {
      const n = ++connections;
      let buf = "";
      c.on("error", () => {});
      c.on("data", (d) => {
        buf += d;
        for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
          const m = JSON.parse(buf.slice(0, i));
          // the first keeper sends the cat, then goes away; the next one says nothing yet
          if (m.type === "hello" && n === 1) {
            c.write(`${JSON.stringify({ type: "cat", seq: 1, room: m.id, x: 100, y: 500, name: "idle", edits: {}, rise: 0, pose: "sit", facing: "right", effects: [], props: [], dust: [] })}\n`);
            setTimeout(() => c.destroy(), 30);
          }
        }
      });
    });
    await new Promise((r) => server.listen(socket, r));
    try {
      const rt = startCat({ env: envFor(), socket, interactive: true, config: {}, hypr: null, seed: 1, step: faller, hub: createSenseHub() });
      running.push(rt);
      let redraws = 0;
      rt.subscribe(() => redraws++);
      rt.setScreen(SCREEN);
      await until(() => rt.render());
      const before = redraws;
      await until(() => connections === 2);
      expect(rt.render()).toBe(null);
      expect(redraws).toBeGreaterThan(before);
      await sleep(100);
      expect(rt.render()).toBe(null);
    } finally {
      server.close();
    }
  });

  test("a window without Hyprland waits for the terminal's cell before it is placed, and guesses after a moment", async () => {
    const env = envFor();
    const socket = uniqueName();
    const { keeper } = await watchedKeeper(socket, env);
    const clock = fakeTime();
    const view = () => keeper.views().find((v) => v.id !== "keeper");
    const start = () => {
      const rt = startCat({ env, socket, interactive: true, config: {}, hypr: null, seed: 1, step: faller, hub: createSenseHub(), now: clock.now, schedule: clock.schedule });
      running.push(rt);
      return rt;
    };
    const slow = start();
    slow.setScreen({ columns: 126, rows: 77, renderer: "default", reducedMotion: false });
    slow.setLedges(LEDGES);
    await until(() => view());
    await clock.pass(1000);
    expect(view().shown).toBe(false);
    expect(slow.grid()).toBe(null);
    await clock.pass(700);
    await until(() => view().shown);
    expect(slow.grid().cell).toEqual({ w: 10, h: 20 });
    slow.stop();
    await until(() => !view());
    // the terminal's own cell is placed at once
    const quick = start();
    quick.setScreen(SCREEN);
    quick.setLedges(LEDGES);
    await until(() => view()?.shown);
    expect(quick.grid().cell).toEqual(CELL);
  });

  test("turning the cat off in /config stops the link within 2 s, and on brings it back", async () => {
    const env = envFor();
    const socket = uniqueName();
    const { keeper } = await watchedKeeper(socket, env);
    const clock = fakeTime();
    const cfg = { meowCat: "adaptive" };
    const a = session({ env, socket, config: () => cfg, now: clock.now, schedule: clock.schedule });
    await until(() => a.rt.render() && a.rt.status().room);
    cfg.meowCat = "off";
    clock.advance(2000);
    expect(a.rt.render()).toBe(null);
    expect(a.rt.status().mode).toBe("off");
    await until(() => keeper.views().every((v) => v.id === "keeper"));
    // the keeper's last word about where the cat is must not outlive the link
    expect(a.rt.status()).toMatchObject({ holding: false, room: null, behavior: null });
    cfg.meowCat = "lively";
    clock.advance(2000);
    expect(a.rt.status().mode).toBe("lively");
    await until(() => a.rt.render());
  });

  test("Final review I5: three keeper failures stop every session's cat, nothing private starts, and /config off and on lifts it", async () => {
    const env = envFor();
    const socket = path.join(env.XDG_RUNTIME_DIR, "meowcode", "cat-v1.sock");
    const clock = fakeTime();
    const cfg = { meowCat: "lively" };
    let broken = true;
    let steps = 0;
    const step = (state, dt, senses, random) => {
      steps++;
      if (broken) throw new Error("a broken brain");
      return faller(state, dt, senses, random);
    };
    const common = { env, socket, step, config: () => cfg, now: clock.now, schedule: clock.schedule };
    const a = session(common);
    const b = session(common);
    b.hub.feed({ type: "focus", focused: false });
    // each keeper fails at its first tick and another session takes over, three times
    for (let i = 0; i < 60 && steps < 3; i++) await clock.pass(100, 50);
    await clock.pass(3000);
    expect(steps).toBe(3);
    expect(fs.existsSync(path.join(env.XDG_RUNTIME_DIR, "meowcode", "cat-stopped"))).toBe(true);
    // no keeper of any kind runs any more, shared or private, and no window shows a cat
    await clock.pass(5000);
    expect(steps).toBe(3);
    expect(a.rt.render()).toBe(null);
    expect(b.rt.render()).toBe(null);
    const answers = await new Promise((r) => {
      const s = net.createConnection(socket);
      s.once("connect", () => (s.destroy(), r(true)));
      s.once("error", () => r(false));
    });
    expect(answers).toBe(false);
    // a new session doesn't start one either
    const c = session(common);
    await clock.pass(3000);
    expect(steps).toBe(3);
    expect(c.rt.render()).toBe(null);
    // off and on in /config: the stop is lifted and the cat comes back
    broken = false;
    cfg.meowCat = "off";
    await clock.pass(2100);
    cfg.meowCat = "lively";
    await clock.pass(2100);
    expect(fs.existsSync(path.join(env.XDG_RUNTIME_DIR, "meowcode", "cat-stopped"))).toBe(false);
    for (let i = 0; i < 40 && !a.rt.render(); i++) await clock.pass(100, 50);
    expect(a.rt.render()).not.toBe(null);
    expect(steps).toBeGreaterThan(3);
  }, 30_000);

  test("with no runtime dir each session keeps its own cat", async () => {
    const socket = uniqueName();
    const env = { CLAUDE_CONFIG_DIR: tmp("meow-cfg-"), HOME: "/nonexistent" };
    const a = session({ env, socket });
    const b = session({ env, socket });
    await until(() => a.rt.render() && b.rt.render());
    // neither is on the shared socket
    const refused = await new Promise((resolve) => {
      const s = net.createConnection(socket);
      s.once("connect", () => (s.destroy(), resolve(false)));
      s.once("error", () => resolve(true));
    });
    expect(refused).toBe(true);
  });

  test("script mode replays events at their times on a cat of its own and saves nothing", async () => {
    const clock = fakeTime();
    const dir = tmp("meow-script-");
    const script = path.join(dir, "cat.jsonl");
    fs.writeFileSync(script, [
      { at: 0, event: { type: "status", status: "working", blockedOn: null } },
      { at: 2000, event: { type: "tool", phase: "end", name: "Bash", ok: false } },
    ].map((l) => JSON.stringify(l)).join("\n"));
    const env = { ...envFor(), MEOWCODE_CAT_SCRIPT: script };
    const socket = uniqueName();
    const a = session({ env, socket, step: undefined, now: clock.now, schedule: clock.schedule });
    await clock.pass(1900);
    expect(a.rt.status().behavior).not.toBe("startle");
    await clock.pass(400);
    await until(() => a.rt.status().behavior === "startle");
    a.rt.stop();
    expect(fs.existsSync(petFile(env))).toBe(false);
  });

  test("coming back after ten minutes away tells the cat", async () => {
    const heard = [];
    const listener = (state, dt, senses) => {
      heard.push(...senses.moments);
      return faller(state, dt);
    };
    const clock = fakeTime();
    const a = session({ env: envFor(), socket: uniqueName(), step: listener, now: clock.now, schedule: clock.schedule });
    await clock.pass(200);
    a.hub.feed({ type: "focus", focused: false });
    clock.advance(11 * 60 * 1000);
    a.hub.feed({ type: "focus", focused: true });
    await clock.pass(300);
    expect(heard.some((m) => m.type === "returned")).toBe(true);
  });

  // A view that can't draw the cat (its screen replaced, the session stopped, a background session
  // nobody is attached to) is no room: the keeper would put the cat there and nobody would see it.
  test("a view whose screen is gone for a second leaves the keeper, and comes back when it is drawn again", async () => {
    const env = envFor();
    const socket = uniqueName();
    const { keeper } = await watchedKeeper(socket, env);
    const clock = fakeTime();
    const here = () => keeper.views().some((v) => v.id !== "keeper");
    const a = session({ env, socket, now: clock.now, schedule: clock.schedule });
    await until(here);
    // a quick remount (React replacing the rows) keeps it
    a.rt.mount()();
    clock.advance(500);
    const again = a.rt.mount();
    clock.advance(2000);
    await sleep(30);
    expect(here()).toBe(true);
    again();
    clock.advance(1000);
    await until(() => !here());
    expect(a.rt.render()).toBe(null);
    a.rt.mount();
    await until(here);
  });

  test("a view whose rows unmount while its frames are still drawn (the transcript view) stays a room", async () => {
    const env = envFor();
    const socket = uniqueName();
    const { keeper } = await watchedKeeper(socket, env);
    const clock = fakeTime();
    const here = () => keeper.views().some((v) => v.id !== "keeper");
    const a = session({ env, socket, now: clock.now, schedule: clock.schedule });
    let drawing = true;
    let asked = 0;
    a.rt.wantFrames(() => (asked++, drawing && a.rt.framed()));
    await until(here);
    a.rt.mount()();
    clock.advance(5000);
    await sleep(30);
    expect(here()).toBe(true);
    expect(asked).toBeGreaterThan(1);
    // the screen was handed away: no frame comes when asked
    drawing = false;
    clock.advance(2100);
    await until(() => !here());
    // drawn again, and watched again: no frame for a second more and it is gone
    a.rt.framed();
    await until(here);
    clock.advance(2100);
    await until(() => !here());
  });

  test("a session stopped with ctrl+z leaves at once and comes back when it continues; a keeper stopped so hands the cat over", async () => {
    const env = envFor();
    const socket = uniqueName();
    const signals = new EventEmitter();
    const a = session({ env, socket, signals });
    await until(() => a.rt.render());
    const b = session({ env, socket });
    b.hub.feed({ type: "focus", focused: false });
    await until(() => b.rt.status().room);
    a.rt.suspend();
    expect(a.rt.render()).toBe(null);
    // a ran the keeper: b takes it over and the cat comes to b's window, the only one left
    b.hub.feed({ type: "focus", focused: true });
    await until(() => b.rt.render(), 3000);
    signals.emit("SIGCONT");
    await until(() => a.rt.status().room);
    expect(signals.listenerCount("SIGCONT")).toBe(0);
  });

  test("a background session is a room only while a terminal is attached to it", async () => {
    const env = envFor();
    const socket = uniqueName();
    const { keeper } = await watchedKeeper(socket, env);
    const here = () => keeper.views().some((v) => v.id !== "keeper");
    let attached = false;
    const subs = new Set();
    const tell = () => subs.forEach((fn) => fn());
    const attach = { attached: () => attached, subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)) };
    session({ env, socket, attach });
    await sleep(60);
    expect(here()).toBe(false);
    attached = true;
    tell();
    await until(here);
    attached = false;
    tell();
    await until(() => !here());
  });

  test("under Hyprland a window not found yet is no room, and attaching looks for the window again", async () => {
    const env = envFor();
    const socket = uniqueName();
    const { keeper } = await watchedKeeper(socket, env);
    const mine = () => keeper.views().find((v) => v.id !== "keeper");
    let client = null;
    let finds = 0;
    const hypr = { window: () => client, monitors: () => [], find: () => finds++ };
    let attached = true;
    const subs = new Set();
    const tell = () => subs.forEach((fn) => fn());
    const attach = { attached: () => attached, subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)) };
    const a = session({ env, socket, hypr, attach });
    await until(mine);
    await sleep(30);
    expect(mine()).toMatchObject({ shown: false, room: false });
    client = { address: "0xabc", at: [0, 0], size: [1260, 1540], workspace: { id: 1 }, mapped: true, hidden: false };
    a.rt.setScreen(SCREEN);
    await until(() => mine()?.room);
    expect(mine().address).toBe("0xabc");
    // the window it had goes: no room again, not one somewhere else
    client = null;
    a.rt.setScreen(SCREEN);
    await until(() => !mine()?.room);
    expect(finds).toBe(0);
    attached = false;
    tell();
    tell(); // a change of the caps while detached is no attach
    attached = true;
    tell();
    tell(); // nor one while attached
    expect(finds).toBe(1);
  });

  test("under Hyprland too, a window waits a moment for the terminal's cell each time it joins before it guesses one", async () => {
    const env = envFor();
    const socket = uniqueName();
    const { keeper } = await watchedKeeper(socket, env);
    const clock = fakeTime();
    const mine = () => keeper.views().find((v) => v.id !== "keeper");
    const client = { address: "0xabc", at: [0, 0], size: [1260, 1540], workspace: { id: 1 }, mapped: true, hidden: false };
    const hypr = { window: () => client, monitors: () => [], find: () => {} };
    let attached = true;
    const subs = new Set();
    const tell = () => subs.forEach((fn) => fn());
    const attach = { attached: () => attached, subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)) };
    const a = startCat({ env, socket, interactive: true, config: {}, hypr, attach, seed: 1, step: faller, hub: createSenseHub(), now: clock.now, schedule: clock.schedule });
    running.push(a);
    a.setScreen({ columns: 126, rows: 77, renderer: "default", reducedMotion: false });
    a.setLedges(LEDGES);
    await until(mine);
    await clock.pass(1000);
    expect(mine().room).toBe(false);
    await clock.pass(700);
    await until(() => mine()?.room); // the guess: the window over its columns and rows
    expect(a.grid().cell).toEqual({ w: 10, h: 20 });
    // detached for a long while, then attached: it waits for this terminal's cell again
    attached = false;
    tell();
    await until(() => !mine());
    clock.advance(60_000);
    attached = true;
    tell();
    await until(mine);
    await clock.pass(1000);
    expect(mine().room).toBe(false);
    a.setScreen({ cell: { w: 9, h: 20 } });
    await until(() => mine()?.room);
    expect(a.grid().cell).toEqual({ w: 9, h: 20 });
  });

  test("a window Hyprland can't find is placed far from the others, shown only while it has focus", async () => {
    const env = envFor();
    const socket = uniqueName();
    const { keeper } = await watchedKeeper(socket, env);
    const mine = () => keeper.views().find((v) => v.id !== "keeper");
    const hypr = { window: () => null, monitors: () => [], find: () => {}, lost: () => true };
    const a = session({ env, socket, hypr });
    await until(() => mine()?.room);
    a.hub.feed({ type: "focus", focused: false });
    await until(() => !mine()?.shown);
    a.hub.feed({ type: "focus", focused: true });
    await until(() => mine()?.shown);
  });

  test("a change of the terminal's size or cell reads the window's geometry again", () => {
    let refreshes = 0;
    const hypr = { window: () => null, monitors: () => [], find: () => {}, refresh: () => refreshes++ };
    const a = session({ env: envFor(), socket: uniqueName(), hypr });
    const after = refreshes;
    a.rt.setScreen({ columns: 100 });
    a.rt.setScreen({ columns: 100 });
    expect(refreshes).toBe(after + 1);
    a.rt.setScreen({ cell: { w: 9, h: 20 } });
    expect(refreshes).toBe(after + 2);
    a.rt.setScreen({ reducedMotion: true });
    expect(refreshes).toBe(after + 2);
  });

  test("a cat waiting in a window on a hidden workspace is not drawn by a window where it was", async () => {
    const socket = uniqueName();
    const sent = [];
    const server = net.createServer((c) => {
      c.on("error", () => {});
      sent.push(c);
    });
    await new Promise((r) => server.listen(socket, r));
    try {
      const a = session({ env: envFor(), socket });
      await until(() => sent.length && a.rt.grid());
      const g = a.rt.grid();
      const cat = { type: "cat", seq: 1, room: "elsewhere", x: g.x + 100, y: g.y + 200, name: "idle", edits: {}, rise: 0, pose: "sit", facing: "right", effects: [], props: [], dust: [] };
      sent[0].write(`${JSON.stringify(cat)}\n`);
      await until(() => a.rt.render());
      sent[0].write(`${JSON.stringify({ ...cat, seq: 2, away: true })}\n`);
      await until(() => !a.rt.render());
    } finally {
      server.close();
    }
  });

  test("another terminal attaching forgets the last one's cell and looks for the window again", () => {
    let gen = 1;
    let finds = 0;
    const subs = new Set();
    const attach = { attached: () => true, kitty: () => true, generation: () => gen, subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)) };
    const client = { address: "0xabc", at: [0, 0], size: [1260, 1540], workspace: { id: 1 }, mapped: true, hidden: false };
    const hypr = { window: () => client, monitors: () => [], find: () => finds++, refresh: () => {} };
    const a = session({ env: envFor(), socket: uniqueName(), attach, hypr });
    a.rt.setScreen({ cell: { w: 9, h: 20 } });
    expect(a.rt.grid().cell).toEqual({ w: 9, h: 20 });
    gen = 2;
    subs.forEach((fn) => fn());
    expect(finds).toBe(1);
    subs.forEach((fn) => fn()); // the same attach again
    expect(finds).toBe(1);
    // the window waits for this terminal's cell, it doesn't use the last one's
    expect(a.rt.grid()).toBe(null);
  });

  test("what the renderer is told of the terminal attached to a background session", () => {
    let attached = false;
    const attach = { attached: () => attached, kitty: () => true, generation: () => 3, subscribe: () => () => {} };
    const bg = session({ env: envFor(), socket: uniqueName(), attach });
    expect(bg.rt.attached()).toEqual({ on: false, kitty: false, generation: 3 });
    attached = true;
    expect(bg.rt.attached()).toEqual({ on: true, kitty: true, generation: 3 });
    const own = session({ env: envFor(), socket: uniqueName() });
    expect(own.rt.attached()).toBe(null);
  });

  test("an exception in a call never reaches the caller", () => {
    const a = session({ env: envFor(), socket: uniqueName() });
    expect(() => a.rt.setLedges(null)).not.toThrow();
    expect(a.rt.render()).toBe(null);
    expect(() => a.rt.interact("pet")).not.toThrow();
    expect(() => a.rt.setScreen(SCREEN)).not.toThrow();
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
