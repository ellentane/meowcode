// The keeper (meow-pet/keeper.js, wire.js): one process runs the cat's brain and every window
// connects to it as a view over a Unix socket. Real sockets on a unique abstract name per test,
// fake views speaking wire.js, and a fake clock for the keeper's ticks (except where real time is
// the point). The windows are the recording of two kitty windows side by side, with cells of
// 10x20 px. Imports the generated tree (MEOWCODE_SRC=...).
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/keeper.js`) && fs.existsSync(`${SRC}/meow-pet/wire.js`);
const suite = present ? describe : describe.skip;
const { startKeeper, keeperAllowed, catStopped, clearCatStop } = present ? await import(`${SRC}/meow-pet/keeper.js`) : {};
const { PROTOCOL, socketPath, encode, lines } = present ? await import(`${SRC}/meow-pet/wire.js`) : {};
const { gridOf } = present ? await import(`${SRC}/meow-pet/world.js`) : {};
const { stepBody } = present ? await import(`${SRC}/meow-pet/body.js`) : {};

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/hypr-clients-two-kitty.json", import.meta.url), "utf8"));
const [winA, winB] = fixture;
const CELL = { w: 10, h: 20 };
const LAYOUT = { columns: 126, rows: 77, cell: CELL };
const gridA = present ? gridOf(winA, 1, LAYOUT) : null; // x 10, y 52
const gridB = present ? gridOf(winB, 1, LAYOUT) : null; // x 1289: 19 px right of A
const FLOOR = 52 + 77 * 20; // both windows' floor line on the desktop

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 1000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(2);
  }
}

const dirs = [];
const keepers = [];
const sockets = [];
const tmp = (p) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (sockets.length) sockets.pop().destroy();
  while (keepers.length) keepers.pop().stop();
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

// what a step draws: the body as it is
const drawn = (s) => ({ x: Math.round(s.body.x), y: Math.round(s.body.y), name: "idle", edits: {}, rise: 0, pose: "stand", facing: s.body.facing, effects: [], props: [], dust: [] });
// scripted brains: one that only falls (it stays on a ledge that holds it) and one that runs right
const faller = (state, dt) => {
  const s = { ...state, body: stepBody(state.body, dt, state.world, { walk: 0 }) };
  return { state: s, behavior: "sit", render: drawn(s) };
};
const runner = (state, dt) => {
  const s = { ...state, body: stepBody(state.body, dt, state.world, { walk: 1, run: true }) };
  return { state: s, behavior: "pace", render: drawn(s) };
};

async function keeperOn(opts = {}) {
  const name = `\0meow-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(name, resolve);
  });
  const env = opts.env ?? { CLAUDE_CONFIG_DIR: tmp("keeper-cfg-"), XDG_RUNTIME_DIR: tmp("keeper-run-") };
  const keeper = startKeeper({ server, env, seed: 1, from: null, mode: () => "lively", ...opts, env });
  keepers.push(keeper);
  return { name, server, keeper, env };
}

// a fake view: plain net client speaking wire.js. synced() waits until the keeper has heard all it
// sent; flushed() until this view has everything the keeper sent before (a hello is answered with
// a status, after what came before it on the same socket).
async function view(k, id) {
  const sock = net.createConnection(k.name);
  sockets.push(sock);
  const got = [];
  sock.on("data", lines((m) => got.push(m)));
  sock.on("error", () => {});
  await new Promise((resolve, reject) => {
    sock.once("connect", resolve);
    sock.once("error", reject);
  });
  let sent = 0;
  const v = {
    id,
    got,
    sock,
    send(msg) {
      sent++;
      sock.write(encode(msg));
    },
    synced: () => until(() => k.keeper.views().find((x) => x.id === id)?.heard === sent),
    hello: { type: "hello", id, title: `${id}-title`, renderer: "fullscreen", cell: CELL, reducedMotion: false },
    async flushed() {
      const n = v.all("status").length;
      v.send(v.hello);
      await until(() => v.all("status").length > n);
    },
    last: (type) => got.findLast((m) => m.type === type) ?? null,
    all: (type) => got.filter((m) => m.type === type),
  };
  return v;
}

// a view of one window: hello, its window, its ledges and its focus
async function windowView(k, id, client, { ledges = [], focused = false, address = client.address, grid = gridOf(client, 1, LAYOUT), shown = true, reducedMotion = false, frame } = {}) {
  const v = await view(k, id);
  v.hello = { ...v.hello, reducedMotion };
  v.send(v.hello);
  v.send({ type: "window", rect: { at: client.at, size: client.size }, grid, address, workspace: client.workspace.id, shown, ...(frame ? { frame } : {}) });
  v.send({ type: "ledges", ledges, keepOut: [] });
  v.send({ type: "focus", focused });
  await v.synced();
  return v;
}
const focus = async (v, focused) => {
  v.send({ type: "focus", focused });
  await v.synced();
};

suite("wire", () => {
  test("Final review I6: the socket is a file in the user's runtime dir, its name carrying the protocol", () => {
    expect(PROTOCOL).toBe(1);
    expect(socketPath({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe("/run/user/1000/meowcode/cat-v1.sock");
    expect(socketPath({})).toBe(null);
  });
  test("lines split on newlines, across chunks, and drop junk and overlong lines", () => {
    const got = [];
    const feed = lines((m) => got.push(m));
    feed(Buffer.from(encode({ type: "a" }) + '{"type":"b"'));
    feed(Buffer.from('}\nnot json\n{"type":"c"}\n'));
    feed(`{"type":"big","pad":"${"x".repeat(70_000)}"}\n`);
    feed(encode({ type: "d", s: "é" }));
    expect(got.map((m) => m.type)).toEqual(["a", "b", "c", "d"]);
  });
});

suite("the keeper", () => {
  test("a cat message reaches every view", async () => {
    const k = await keeperOn(); // real clock and timers
    const a = await view(k, "a");
    const b = await view(k, "b");
    for (const [v, client, focused] of [[a, winA, true], [b, winB, false]]) {
      v.send({ type: "hello", id: v.id, title: v.id, renderer: "fullscreen", cell: CELL, reducedMotion: false });
      v.send({ type: "window", rect: { at: client.at, size: client.size }, grid: gridOf(client, 1, LAYOUT), address: client.address, workspace: 1, shown: true });
      v.send({ type: "ledges", ledges: [], keepOut: [] });
      v.send({ type: "focus", focused });
    }
    const sent = Date.now();
    await until(() => a.last("cat") && b.last("cat"), 100);
    expect(Date.now() - sent).toBeLessThanOrEqual(100);
    for (const v of [a, b]) expect(v.last("cat")).toMatchObject({ room: "a", y: FLOOR });
  });

  test("walks across into the neighbour room", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: runner, from: { room: "a", x: 1100, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    const b = await windowView(k, "b", winB);
    clock.advance(1000);
    await until(() => a.last("cat")?.x > 1100);
    expect(a.last("cat").room).toBe("a");
    clock.advance(4000); // 70 px/s: the middle passes A's right side
    await until(() => a.last("cat")?.room === "b");
    const trace = a.last("trace");
    expect(trace).toMatchObject({ room: "a", side: "right", title: "b-title" });
    const cat = b.last("cat");
    expect(cat.x + 32).toBeGreaterThan(gridB.x);
    expect(cat.y).toBe(FLOOR);
    clock.advance(1000);
    await until(() => b.last("cat").x > cat.x);
    expect(b.last("cat").room).toBe("b");
  });

  test("walks across into the neighbour window over the margins round the text (kitty's window_margin_width)", async () => {
    const clock = fakeTime();
    // 4 columns fewer: 20 px of margin each side, the text 59 px apart while the windows touch
    const narrow = { ...LAYOUT, columns: 122 };
    const [ga, gb] = [gridOf(winA, 1, narrow), gridOf(winB, 1, narrow)];
    expect(gb.x - (ga.x + 122 * CELL.w)).toBeGreaterThan(40);
    const frameOf = (w) => ({ x0: w.at[0], x1: w.at[0] + w.size[0] - 1, y0: w.at[1], y1: w.at[1] + w.size[1] - 1 });
    const k = await keeperOn({ ...clock, step: runner, from: { room: "a", x: ga.x + 1060, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true, grid: ga, frame: frameOf(winA) });
    const b = await windowView(k, "b", winB, { grid: gb, frame: frameOf(winB) });
    clock.advance(6000);
    await until(() => a.last("cat")?.room === "b");
    expect(a.last("trace")).toMatchObject({ room: "a", side: "right" });
    clock.advance(1500);
    await b.flushed();
    // handed over half way across the margin, and on over the rest of it at its own pace: no step
    // of the way is a jump (70 px/s is 2.3 px a tick)
    const cats = b.all("cat");
    const first = cats.findIndex((c) => c.room === "b");
    const half = (ga.x + 122 * CELL.w + gb.x) / 2;
    expect(Math.abs(cats[first].x + 32 - half)).toBeLessThanOrEqual(3);
    for (let i = 1; i < cats.length; i++) expect(cats[i].x - cats[i - 1].x).toBeLessThanOrEqual(3);
    expect(cats.at(-1).x).toBeGreaterThan(gb.x);
    expect(cats.every((c) => c.y === FLOOR)).toBe(true);
  });

  test("and back the other way: the same line between the two, and no jump either", async () => {
    const clock = fakeTime();
    const narrow = { ...LAYOUT, columns: 122 };
    const [ga, gb] = [gridOf(winA, 1, narrow), gridOf(winB, 1, narrow)];
    const frameOf = (w) => ({ x0: w.at[0], x1: w.at[0] + w.size[0] - 1, y0: w.at[1], y1: w.at[1] + w.size[1] - 1 });
    const west = (state, dt) => {
      const s = { ...state, body: stepBody(state.body, dt, state.world, { walk: -1, run: true }) };
      return { state: s, behavior: "pace", render: drawn(s) };
    };
    const k = await keeperOn({ ...clock, step: west, from: { room: "b", x: gb.x + 100, y: FLOOR } });
    const a = await windowView(k, "a", winA, { grid: ga, frame: frameOf(winA) });
    const b = await windowView(k, "b", winB, { focused: true, grid: gb, frame: frameOf(winB) });
    clock.advance(4000);
    await until(() => b.last("cat")?.room === "a");
    expect(b.last("trace")).toMatchObject({ room: "b", side: "left" });
    clock.advance(1500);
    await a.flushed();
    const cats = a.all("cat");
    const first = cats.findIndex((c) => c.room === "a");
    const half = (ga.x + 122 * CELL.w + gb.x) / 2;
    expect(Math.abs(cats[first].x + 32 - half)).toBeLessThanOrEqual(3);
    for (let i = 1; i < cats.length; i++) expect(cats[i - 1].x - cats[i].x).toBeLessThanOrEqual(3);
    expect(cats.at(-1).x + 64).toBeLessThan(ga.x + 122 * CELL.w);
    expect(cats.every((c) => c.y === FLOOR)).toBe(true);
  });

  test("Final review M4: walking across, the dust stays where it is on the desktop and the yarn stays behind", async () => {
    const clock = fakeTime();
    // runs right, having rolled the yarn and kicked up dust in A once
    const player = (state, dt) => {
      const s = { ...state, body: stepBody(state.body, dt, state.world, { walk: 1, run: true }) };
      if (!state.played) {
        s.played = true;
        s.yarn = { x: 900, y: state.world.height, vx: 0, until: Infinity };
        s.dust = [{ x: 950, y: state.world.height - 2, vx: 0, ttl: 99 }];
      }
      const render = { ...drawn(s), props: s.yarn ? [{ kind: "yarn", x: s.yarn.x, y: s.yarn.y }] : [], dust: s.dust.map(({ x, y }) => ({ x, y })) };
      return { state: s, behavior: "pace", render };
    };
    const k = await keeperOn({ ...clock, step: player, from: { room: "a", x: 1150, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    await windowView(k, "b", winB);
    clock.advance(500);
    await until(() => a.last("cat")?.props.length);
    const before = a.last("cat");
    expect(before.props).toEqual([{ kind: "yarn", x: gridA.x + 900, y: FLOOR }]);
    expect(before.dust).toEqual([{ x: gridA.x + 950, y: FLOOR - 2 }]);
    clock.advance(3000);
    await until(() => a.last("cat")?.room === "b");
    clock.advance(100);
    await sleep(5);
    const after = a.last("cat");
    expect(after.room).toBe("b");
    expect(after.dust).toEqual(before.dust);
    // not pulled along to B's edge
    expect(after.props).toEqual([]);
  });

  test("Final review M4: through the door, the yarn stays behind", async () => {
    const clock = fakeTime();
    const player = (state, dt) => {
      const s = { ...state, body: stepBody(state.body, dt, state.world, { walk: 0 }) };
      if (!state.played) {
        s.played = true;
        s.yarn = { x: 300, y: state.world.height, vx: 0, until: Infinity };
      }
      return { state: s, behavior: "sit", render: { ...drawn(s), props: s.yarn ? [{ kind: "yarn", x: s.yarn.x, y: s.yarn.y }] : [] } };
    };
    const k = await keeperOn({ ...clock, step: player, from: { room: "a", x: 600, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    clock.advance(100);
    await until(() => a.last("cat")?.props.length);
    // a window far to the right, out of reach, calls it
    const f = await windowView(k, "f", { ...winB, address: "0xfar", at: [4000, 51] });
    f.send({ type: "command", name: "come" });
    await f.synced();
    clock.advance(500);
    await until(() => f.last("cat")?.room === "f");
    expect(f.last("cat").props).toEqual([]);
  });

  test("the door brings it to a focused room out of reach", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller });
    const a = await windowView(k, "a", winA, { focused: true });
    clock.advance(100);
    await until(() => a.last("cat"));
    expect(a.last("cat").room).toBe("a");
    // a window on another monitor, far to the right: no neighbour of A
    const far = { ...winB, address: "0xfar", at: [4000, 51] };
    await focus(a, false);
    const f = await windowView(k, "f", far, { focused: true });
    clock.advance(2900);
    await f.flushed();
    expect(f.last("cat").room).toBe("a");
    expect(f.last("trace")).toBe(null);
    clock.advance(500); // the next resting tick after 3000 ms
    await until(() => f.last("cat")?.room === "f");
    expect(f.last("cat").x).toBe(gridOf(far, 1, LAYOUT).x); // in by its left side, nearest A
    expect(f.last("trace")).toMatchObject({ room: "a", side: null, title: "f-title" });
  });

  test("a cat that doesn't walk comes to a focused neighbour through the door", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { room: "a", x: 600, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true, reducedMotion: true });
    const b = await windowView(k, "b", winB);
    clock.advance(100);
    await until(() => a.last("cat"));
    await focus(a, false);
    await focus(b, true);
    clock.advance(2900);
    await b.flushed();
    expect(b.last("cat").room).toBe("a");
    clock.advance(500);
    await until(() => b.last("cat")?.room === "b");
    expect(b.last("trace")).toMatchObject({ room: "a", side: null, title: "b-title" });
  });

  test("a neighbour the cat could walk to gets it through the door after 12 s", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { room: "a", x: 600, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    const b = await windowView(k, "b", winB);
    clock.advance(100);
    await until(() => a.last("cat"));
    await focus(a, false);
    await focus(b, true);
    clock.advance(11_900);
    await b.flushed();
    expect(b.last("cat").room).toBe("a");
    clock.advance(500);
    await until(() => b.last("cat")?.room === "b");
  });

  // ---- you look at another window: the cat goes there on its own feet (the real brain) ----
  const QUIET = { status: "idle", blockedOn: null, streaming: false, typing: null, focused: true, away: false, helpers: 0 };
  // a keeper whose cat has this inner life (pet.json), in the setting people have by default
  async function keeperWith(clock, inner, opts) {
    const env = { CLAUDE_CONFIG_DIR: tmp("keeper-cfg-"), XDG_RUNTIME_DIR: tmp("keeper-run-") };
    fs.mkdirSync(path.join(env.CLAUDE_CONFIG_DIR, "meowcode"), { recursive: true });
    const pet = { v: 1, name: null, mood: 0.2, energy: 0.9, bond: 0, lastSeen: clock.now(), born: clock.now(), counts: {}, recent: {}, ...inner };
    fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, "meowcode", "pet.json"), JSON.stringify(pet));
    return keeperOn({ ...clock, env, mode: () => "adaptive", ...opts });
  }
  // the clock goes on, the sockets keeping up
  const pass = async (clock, seconds) => {
    for (let i = 0; i < seconds * 4; i++) {
      clock.advance(250);
      await sleep(0);
    }
  };
  const look = async (from, to) => {
    await focus(from, false);
    await focus(to, true);
  };
  const sides = (v) => v.all("trace").map((t) => t.side);
  const frameOf = (w) => ({ x0: w.at[0], x1: w.at[0] + w.size[0] - 1, y0: w.at[1], y1: w.at[1] + w.size[1] - 1 });

  test("you look at the neighbour: the cat walks across to it, whatever its mood, and never comes through the door", async () => {
    const moods = [
      { inner: { bond: 0 }, snapshot: QUIET },
      { inner: { bond: 0.3 }, snapshot: { ...QUIET, status: "working" } },
      { inner: { bond: 0.3 }, snapshot: { ...QUIET, typing: { length: 4, cursor: 12 } } },
      { inner: { bond: 0, energy: 0.1 }, snapshot: { ...QUIET, streaming: true } }, // asleep, most likely
    ];
    for (const seed of [1, 2, 3])
      for (const mood of moods) {
        const clock = fakeTime();
        const k = await keeperWith(clock, mood.inner, { seed, from: { room: "a", x: gridA.x + 600, y: FLOOR } });
        const a = await windowView(k, "a", winA, { focused: true });
        const b = await windowView(k, "b", winB);
        a.send({ type: "senses", snapshot: mood.snapshot });
        await a.synced();
        await pass(clock, 4);
        await look(a, b);
        await pass(clock, 30);
        await a.flushed();
        expect(sides(a)).toEqual(["right"]);
        const cat = a.last("cat");
        expect(cat.room).toBe("b");
        // and on in past the side: the whole cat is over B's text
        expect(cat.x).toBeGreaterThanOrEqual(gridB.x);
        expect(cat.y).toBe(FLOOR);
        k.keeper.stop();
      }
  });

  test("a glance at the neighbour doesn't move it", async () => {
    const clock = fakeTime();
    const k = await keeperWith(clock, { bond: 0.9 }, { from: { room: "a", x: gridA.x + 600, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    const b = await windowView(k, "b", winB);
    await pass(clock, 4);
    for (let i = 0; i < 3; i++) {
      await look(a, b);
      await pass(clock, 0.75);
      await look(b, a);
      await pass(clock, 2);
    }
    await a.flushed();
    expect(sides(a)).toEqual([]);
    expect(a.all("status").some((m) => m.behavior === "visit")).toBe(false);
    expect(a.last("cat").room).toBe("a");
  });

  test("you look at the window below, then the one above: it drops through the floor and climbs back, never through the door", async () => {
    const layout = { columns: 120, rows: 29, cell: CELL };
    const top = { ...winA, address: "0xtop", at: [0, 0], size: [1260, 620] };
    const low = { ...winA, address: "0xlow", at: [0, 630], size: [1260, 620] };
    const [gt, gl] = [gridOf(top, 1, layout), gridOf(low, 1, layout)];
    // each window's floor is its prompt's rule, six rows up from the bottom of its text
    const floors = { t: gt.y + 23 * CELL.h, b: gl.y + 23 * CELL.h };
    for (const seed of [1, 2]) {
      const clock = fakeTime();
      const k = await keeperWith(clock, { bond: 0 }, { seed, from: { room: "t", x: gt.x + 300, y: floors.t } });
      const t = await windowView(k, "t", top, { focused: true, grid: gt, frame: frameOf(top) });
      const b = await windowView(k, "b", low, { grid: gl, frame: frameOf(low) });
      for (const v of [t, b]) v.send({ type: "ledges", ledges: [{ c0: 0, c1: 119, row: 23 }], keepOut: [], floor: 23 });
      await t.synced();
      await b.synced();
      await pass(clock, 4);
      const before = t.all("cat").length;
      await look(t, b);
      await pass(clock, 30);
      await t.flushed();
      expect(sides(t)).toEqual(["down"]);
      expect(t.last("cat")).toMatchObject({ room: "b", y: floors.b });
      // seen all the way: from the rule down through the prompt's rows, the gap, and in from the top
      const fall = t.all("cat").slice(before).filter((c) => c.y > floors.t && c.y < floors.b);
      expect(fall.length).toBeGreaterThan(10);
      expect(fall.every((c, i) => i === 0 || (c.y >= fall[i - 1].y && c.y - fall[i - 1].y < 64))).toBe(true);
      expect(new Set(fall.map((c) => c.x)).size).toBe(1);
      await look(b, t);
      await pass(clock, 40);
      await t.flushed();
      expect(sides(t)).toEqual(["down", "up"]);
      expect(t.last("cat")).toMatchObject({ room: "t", y: floors.t });
      k.keeper.stop();
    }
  });

  test("a window two rooms away: it goes through the one between, an exit at a time", async () => {
    // A top left, B below it, C the full height on the right: from C's floor only B is in reach
    const half = { columns: 126, rows: 38, cell: CELL };
    const A = { ...winA, address: "0xa", at: [6, 51], size: [1269, 766] };
    const B = { ...winA, address: "0xb", at: [6, 827], size: [1269, 767] };
    const [ga, gb] = [gridOf(A, 1, half), gridOf(B, 1, half)];
    const clock = fakeTime();
    const k = await keeperWith(clock, { bond: 0 }, { from: { room: "c", x: gridB.x + 600, y: FLOOR } });
    const c = await windowView(k, "c", winB, { focused: true, frame: frameOf(winB) });
    const a = await windowView(k, "a", A, { grid: ga, frame: frameOf(A) });
    await windowView(k, "b", B, { grid: gb, frame: frameOf(B) });
    await pass(clock, 4);
    await look(c, a);
    await pass(clock, 60);
    await c.flushed();
    expect(sides(c)).toEqual(["left", "up"]);
    expect(c.last("cat")).toMatchObject({ room: "a", y: ga.y + 38 * CELL.h });
    // through B without stopping to arrive there
    expect(c.all("status").some((m) => m.behavior === "arrive")).toBe(false);
  });

  test("a neighbour whose floor is out of a hop's reach: it claws up the side and leaps across, not through the door", async () => {
    for (const seed of [1, 2]) {
      const clock = fakeTime();
      const k = await keeperWith(clock, { bond: 0 }, { seed, from: { room: "a", x: gridA.x + 600, y: FLOOR } });
      const a = await windowView(k, "a", winA, { focused: true });
      const b = await windowView(k, "b", winB);
      // B's prompt box is tall (a dialog): its floor 17 rows above A's
      b.send({ type: "ledges", ledges: [{ c0: 0, c1: 125, row: 60 }], keepOut: [], floor: 60 });
      await b.synced();
      const high = gridB.y + 60 * CELL.h;
      await pass(clock, 4);
      const before = a.all("cat").length;
      await look(a, b);
      await pass(clock, 30);
      await a.flushed();
      expect(sides(a)).toEqual(["right"]);
      const cats = a.all("cat").slice(before);
      // up A's right side, flush against it, on the frames clawing that side
      const claws = cats.filter((c) => /^wallE[12]$/.test(c.name));
      expect(claws.length).toBeGreaterThan(60);
      expect(claws.every((c) => c.room === "a" && c.x === gridA.x + 126 * CELL.w - 64)).toBe(true);
      expect(claws.every((c, i) => i === 0 || c.y <= claws[i - 1].y)).toBe(true);
      expect(claws[0].y).toBeGreaterThan(FLOOR - 12);
      expect(claws.at(-1).y).toBeLessThan(high + 4);
      // then across in one leap: no step of the whole way is a jump
      for (let i = 1; i < cats.length; i++) expect(Math.hypot(cats[i].x - cats[i - 1].x, cats[i].y - cats[i - 1].y)).toBeLessThan(16);
      expect(cats.at(-1)).toMatchObject({ room: "b", y: high });
      expect(cats.at(-1).x).toBeGreaterThanOrEqual(gridB.x);
      // and back down it is a walk off the side and a fall
      await look(b, a);
      await pass(clock, 30);
      await a.flushed();
      expect(sides(a)).toEqual(["right", "left"]);
      expect(a.last("cat")).toMatchObject({ room: "a", y: FLOOR });
      k.keeper.stop();
    }
  });

  test("up on a ledge no exit leads on from, it gets down first and then goes", async () => {
    // B is a short window by the foot of A's right side: from A's high ledge it is out of reach
    const short = { ...winB, at: [winB.at[0], 51 + 1543 - 600], size: [winB.size[0], 600] };
    const gs = gridOf(short, 1, { ...LAYOUT, rows: 29 });
    const clock = fakeTime();
    const ledgeY = gridA.y + 10 * CELL.h;
    const k = await keeperWith(clock, { bond: 0 }, { from: { room: "a", x: gridA.x + 600, y: ledgeY } });
    const a = await windowView(k, "a", winA, { focused: true, ledges: [{ c0: 0, c1: 125, row: 10 }] });
    const b = await windowView(k, "b", short, { grid: gs });
    await pass(clock, 1);
    await a.flushed();
    expect(a.last("cat").y).toBe(ledgeY);
    await look(a, b);
    await pass(clock, 40);
    await a.flushed();
    expect(sides(a)).toEqual(["right"]);
    expect(a.last("cat")).toMatchObject({ room: "b", y: gs.y + 29 * CELL.h });
    // straight down through the ledge where it stood, then along A's floor
    const inA = a.all("cat").filter((c) => c.room === "a");
    const fall = inA.slice(0, inA.findIndex((c) => c.y === FLOOR)).filter((c) => c.y > ledgeY);
    expect(fall.length).toBeGreaterThan(10);
    expect(new Set(fall.map((c) => c.x)).size).toBe(1);
  });

  test("a sleeping cat is not doored while it wakes: it lets you look a while, stretches, and walks over", async () => {
    const clock = fakeTime();
    const k = await keeperWith(clock, { bond: 0, energy: 0.05 }, { from: { room: "a", x: gridA.x + 900, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    const b = await windowView(k, "b", winB);
    await pass(clock, 8);
    await a.flushed();
    expect(a.last("status").behavior).toBe("sleep");
    await look(a, b);
    await pass(clock, 3.5);
    await a.flushed();
    expect(a.last("status").behavior).toBe("sleep");
    expect(a.last("cat").room).toBe("a");
    await pass(clock, 1.5);
    await a.flushed();
    expect(a.last("status").behavior).toBe("visit");
    expect(a.last("cat")).toMatchObject({ room: "a", pose: "stretch" });
    await pass(clock, 20);
    await a.flushed();
    expect(sides(a)).toEqual(["right"]);
    expect(a.last("cat").room).toBe("b");
  });

  test("when you look away from every window a cat in the air still comes down, and then the clock stops", async () => {
    const clock = fakeTime();
    let steps = 0;
    const counted = (state, dt) => {
      steps++;
      return faller(state, dt);
    };
    const k = await keeperOn({ ...clock, step: counted, from: { room: "a", x: gridA.x + 300, y: gridA.y + 400 } });
    const a = await windowView(k, "a", winA, { focused: true });
    clock.advance(100);
    await until(() => a.last("cat"));
    expect(a.last("cat").y).toBeLessThan(FLOOR);
    await focus(a, false);
    await pass(clock, 3);
    await a.flushed();
    expect(a.last("cat").y).toBe(FLOOR);
    const landed = steps;
    await pass(clock, 10);
    expect(steps).toBe(landed);
    // and a look starts it again
    await focus(a, true);
    await pass(clock, 1);
    expect(steps).toBeGreaterThan(landed);
  });

  test("a window that waits for you keeps the cat while you look at another; when it has its answer the cat comes", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { room: "a", x: 600, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    const b = await windowView(k, "b", winB);
    a.send({ type: "waiting", waiting: true });
    await a.synced();
    await look(a, b);
    await pass(clock, 20);
    await b.flushed();
    expect(b.last("cat").room).toBe("a");
    expect(sides(b)).toEqual([]);
    a.send({ type: "waiting", waiting: false });
    await a.synced();
    await pass(clock, 2.5); // a moment to set off by itself (this brain never does)
    await b.flushed();
    expect(b.last("cat").room).toBe("a");
    await pass(clock, 1.5);
    await b.flushed();
    expect(b.last("cat").room).toBe("b");
  });

  test("through the door from the window right above or below it comes in over where it was: down through the top, up through the floor", async () => {
    const layout = { columns: 120, rows: 29, cell: CELL };
    const top = { ...winA, address: "0xtop", at: [0, 0], size: [1260, 620] };
    const low = { ...winA, address: "0xlow", at: [0, 630], size: [1260, 620] };
    const [gt, gl] = [gridOf(top, 1, layout), gridOf(low, 1, layout)];
    const floors = { t: gt.y + 29 * CELL.h, b: gl.y + 29 * CELL.h };
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { room: "t", x: gt.x + 300, y: floors.t } });
    const t = await windowView(k, "t", top, { focused: true, grid: gt, frame: frameOf(top) });
    const b = await windowView(k, "b", low, { grid: gl, frame: frameOf(low) });
    await pass(clock, 1);
    b.send({ type: "command", name: "come" });
    await b.synced();
    await pass(clock, 3);
    await t.flushed();
    const down = t.all("cat").filter((c) => c.room === "b");
    expect(t.last("trace")).toMatchObject({ room: "t", side: null });
    expect(down[0].y).toBeLessThanOrEqual(gl.y + 30); // just in through the top
    expect(down.every((c) => c.x === gt.x + 300)).toBe(true); // never at a side
    expect(down.at(-1).y).toBe(floors.b);
    const seen = t.all("cat").length;
    t.send({ type: "command", name: "come" });
    await t.synced();
    await pass(clock, 3);
    await t.flushed();
    const up = t.all("cat").slice(seen).filter((c) => c.room === "t");
    expect(up[0].y).toBeGreaterThan(floors.t); // under the floor, on its way up
    expect(up.every((c) => c.x === gt.x + 300)).toBe(true);
    expect(up.every((c, i) => i === 0 || c.y <= up[i - 1].y)).toBe(true);
    expect(up.at(-1).y).toBe(floors.t);
  });

  test("through the door into a window where it doesn't walk it stands on the floor, whole inside", async () => {
    const layout = { columns: 120, rows: 29, cell: CELL };
    const top = { ...winA, address: "0xtop", at: [0, 0], size: [1260, 620] };
    const low = { ...winA, address: "0xlow", at: [0, 630], size: [1260, 620] };
    const [gt, gl] = [gridOf(top, 1, layout), gridOf(low, 1, layout)];
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { room: "t", x: gt.x + 300, y: gt.y + 29 * CELL.h } });
    const t = await windowView(k, "t", top, { focused: true, grid: gt, frame: frameOf(top) });
    const b = await windowView(k, "b", low, { grid: gl, frame: frameOf(low), reducedMotion: true, ledges: [{ c0: 0, c1: 60, row: 8 }] });
    await pass(clock, 1);
    b.send({ type: "command", name: "come" });
    await b.synced();
    await pass(clock, 1);
    await t.flushed();
    const there = t.all("cat").filter((c) => c.room === "b");
    expect(there.length).toBeGreaterThan(0);
    expect(there.every((c) => c.x === gt.x + 300 && c.y === gl.y + 29 * CELL.h)).toBe(true);
  });

  test("the door brings it in on the floor, not up on the highest ledge by the side", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { room: "a", x: 600, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    const far = { ...winB, address: "0xfar", at: [4000, 51] };
    const f = await windowView(k, "f", far, { ledges: [{ c0: 0, c1: 60, row: 5 }, { c0: 0, c1: 60, row: 30 }] });
    await pass(clock, 1);
    f.send({ type: "command", name: "come" });
    await f.synced();
    await pass(clock, 1);
    await a.flushed();
    expect(a.last("cat")).toMatchObject({ room: "f", x: gridOf(far, 1, LAYOUT).x, y: FLOOR });
  });

  test("the prompt box growing and shrinking takes a cat standing on its rule along, with no fall between", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { room: "a", x: gridA.x + 100, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    const at = (row) => gridA.y + row * CELL.h;
    await pass(clock, 0.5);
    for (const row of [70, 64, 71]) {
      a.send({ type: "ledges", ledges: [{ c0: 0, c1: 125, row }], keepOut: [], floor: row });
      await a.synced();
      await pass(clock, 1);
      await a.flushed();
      expect(a.last("cat").y).toBe(at(row));
    }
    expect([...new Set(a.all("cat").map((c) => c.y))]).toEqual([FLOOR, at(70), at(64), at(71)]);
  });

  test("a view that stops reading is dropped, the others go on", async () => {
    const clock = fakeTime();
    // a cat that shows something new every tick, with a lot to draw
    const busy = (state) => {
      const s = { ...state, n: (state.n ?? 0) + 1 };
      const effects = Array.from({ length: 40 }, (_, i) => ({ glyph: "*", dx: i, dy: s.n % 50, ttl: 1 }));
      return { state: s, behavior: "sit", render: { ...drawn(s), effects } };
    };
    const k = await keeperOn({ ...clock, step: busy });
    const a = await windowView(k, "a", winA, { focused: true });
    const stuck = await windowView(k, "stuck", winB);
    stuck.sock.pause(); // a suspended session: its socket stays open, nothing reads it
    // (paused, it never reads up to its own close either: the keeper's side tells)
    const ids = () => k.keeper.views().map((v) => v.id);
    for (let i = 0; i < 400 && ids().length === 2; i++) {
      clock.advance(1000);
      await sleep(1);
    }
    expect(ids()).toEqual(["a"]);
    const seen = a.last("cat").seq;
    clock.advance(1000);
    await until(() => a.last("cat").seq > seen);
  });

  test("tabs of one window make one room", async () => {
    const clock = fakeTime();
    const row = (r) => [{ c0: 10, c1: 40, row: r }];
    const onLedge = { room: "t2", x: gridA.x + 200, y: gridA.y + 50 * CELL.h };
    const k = await keeperOn({ ...clock, step: faller, from: onLedge });
    const t1 = await windowView(k, "t1", winA, { ledges: row(30) });
    const t2 = await windowView(k, "t2", winA, { ledges: row(50), focused: true });
    expect(k.keeper.views().filter((v) => v.room).map((v) => v.id)).toEqual(["t2"]);
    clock.advance(500);
    await until(() => t2.last("cat"));
    expect(t2.last("cat")).toMatchObject({ room: "t2", x: onLedge.x, y: onLedge.y });
    // the other tab comes to the front: its ledges count, and the one under the cat is gone
    await focus(t2, false);
    await focus(t1, true);
    expect(k.keeper.views().filter((v) => v.room).map((v) => v.id)).toEqual(["t1"]);
    clock.advance(2000);
    await until(() => t1.last("cat")?.y === FLOOR);
    await t1.flushed();
    expect(t1.last("cat").room).toBe("t1");
    expect(t1.last("trace")).toBe(null);
  });

  test("a vanished room sends the cat through the door", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { room: "a", x: 600, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    const b = await windowView(k, "b", winB);
    clock.advance(100);
    await until(() => a.last("cat"));
    await focus(a, false);
    await focus(b, true);
    clock.advance(1000); // B can walk to A: no door
    await b.flushed();
    expect(b.last("cat").room).toBe("a");
    // A's workspace is no longer shown: the cat waits there until B has been focused for the door's wait
    a.send({ type: "window", rect: { at: winA.at, size: winA.size }, grid: gridA, address: winA.address, workspace: 1, shown: false });
    await a.synced();
    clock.advance(100);
    await b.flushed();
    expect(b.last("cat").room).toBe("a");
    clock.advance(2400);
    await until(() => b.last("cat")?.room === "b");
    expect(b.last("trace")).toMatchObject({ room: "a", title: "b-title" });
    // A is shown again and focused; B's view goes away
    a.send({ type: "window", rect: { at: winA.at, size: winA.size }, grid: gridA, address: winA.address, workspace: 1, shown: true });
    await focus(b, false);
    await focus(a, true);
    clock.advance(1000);
    await a.flushed();
    expect(a.last("cat").room).toBe("b");
    b.sock.destroy();
    await until(() => k.keeper.views().length === 1);
    clock.advance(100);
    await until(() => a.last("cat")?.room === "a");
    expect(a.last("cat").x).toBe(gridA.x + 1260 - 64); // in by its right side, nearest B
  });

  test("a cat whose window's workspace is hidden waits there, and is where it was when it is shown again", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { room: "a", x: 600, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    const b = await windowView(k, "b", winB);
    clock.advance(100);
    await until(() => a.last("cat"));
    const before = a.last("cat");
    // another workspace, a window that isn't Meowcode focused: nothing calls the cat
    a.send({ type: "window", rect: { at: winA.at, size: winA.size }, grid: gridA, address: winA.address, workspace: 1, shown: false });
    await focus(a, false);
    clock.advance(10_000);
    await b.flushed();
    expect(b.last("cat").room).toBe("a");
    // a window where A was, on the workspace now shown, must not draw it: the cat is marked away
    expect(b.last("cat").away).toBe(true);
    expect(b.all("trace")).toEqual([]);
    a.send({ type: "window", rect: { at: winA.at, size: winA.size }, grid: gridA, address: winA.address, workspace: 1, shown: true });
    await focus(a, true);
    clock.advance(1000);
    await a.flushed();
    expect(a.last("cat")).toMatchObject({ room: "a", x: before.x, y: before.y });
    expect(a.last("cat").away).toBeUndefined();
    expect(a.all("trace")).toEqual([]);
  });

  test("a keeper taking over waits for the cat's hidden window rather than sending it elsewhere", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { room: "a", x: 600, y: FLOOR } });
    const a = await windowView(k, "a", winA, { shown: false });
    const b = await windowView(k, "b", winB, { focused: true });
    clock.advance(2000);
    await b.flushed();
    expect(b.all("trace")).toEqual([]);
    expect(b.last("cat")?.room ?? "a").toBe("a");
    clock.advance(1500); // B has been focused for the door's wait
    await until(() => b.last("cat")?.room === "b");
    expect(a.sock.destroyed).toBe(false);
  });

  test("with the real brain: drops into the waiting window below, then climbs back up when the one above waits", async () => {
    const clock = fakeTime();
    const layout = { columns: 120, rows: 29, cell: CELL };
    const top = { ...winA, address: "0xtop", at: [0, 0], size: [1260, 620] };
    const low = { ...winA, address: "0xlow", at: [0, 630], size: [1260, 620] };
    const frameOf = (w) => ({ x0: w.at[0], x1: w.at[0] + w.size[0] - 1, y0: w.at[1], y1: w.at[1] + w.size[1] - 1 });
    const [gt, gl] = [gridOf(top, 1, layout), gridOf(low, 1, layout)];
    const k = await keeperOn({ ...clock, from: { room: "t", x: gt.x + 300, y: gt.y + 29 * CELL.h } });
    const t = await windowView(k, "t", top, { focused: true, grid: gt, frame: frameOf(top) });
    const b = await windowView(k, "b", low, { grid: gl, frame: frameOf(low) });
    b.send({ type: "waiting", waiting: true });
    await b.synced();
    const until = async (room, seconds) => {
      for (let i = 0; i < seconds * 10 && t.last("cat")?.room !== room; i++) {
        clock.advance(100);
        await sleep(1);
      }
      await t.flushed();
      return t.last("cat")?.room;
    };
    expect(await until("b", 30)).toBe("b");
    expect(t.last("trace")).toMatchObject({ room: "t", side: "down" });
    // it came in falling through the low window's top, and is down on its floor
    for (let i = 0; i < 30; i++) clock.advance(100);
    await t.flushed();
    expect(t.last("cat").y).toBe(gl.y + 29 * CELL.h);
    // you look at the low window; the top one waits for you: up it goes, clawing a side
    b.send({ type: "waiting", waiting: false });
    await focus(t, false);
    await focus(b, true);
    t.send({ type: "waiting", waiting: true });
    await t.synced();
    const seen = t.all("cat").length;
    expect(await until("t", 40)).toBe("t");
    expect(t.last("trace")).toMatchObject({ room: "b", side: "up" });
    expect(t.all("cat").slice(seen).some((c) => /^wall[EW][12]$/.test(c.name))).toBe(true);
    // you come to the top window: it pulls itself up onto the floor and stays
    t.send({ type: "waiting", waiting: false });
    await focus(b, false);
    await focus(t, true);
    for (let i = 0; i < 30; i++) clock.advance(100);
    await t.flushed();
    expect(t.last("cat")).toMatchObject({ room: "t", y: gt.y + 29 * CELL.h });
  });

  // Review of the climbing branch: the same window below, another tab, so the same world
  test("drops into the tab the window below shows now, not the one it showed before", async () => {
    const clock = fakeTime();
    const layout = { columns: 120, rows: 29, cell: CELL };
    const top = { ...winA, address: "0xtop", at: [0, 0], size: [1260, 620] };
    const low = { ...winA, address: "0xlow", at: [0, 630], size: [1260, 620] };
    const frameOf = (w) => ({ x0: w.at[0], x1: w.at[0] + w.size[0] - 1, y0: w.at[1], y1: w.at[1] + w.size[1] - 1 });
    const [gt, gl] = [gridOf(top, 1, layout), gridOf(low, 1, layout)];
    let go = false;
    const dropper = (state, dt) => {
      const s = { ...state, body: stepBody(state.body, dt, state.world, { drop: go }) };
      return { state: s, behavior: "visit", render: drawn(s) };
    };
    const k = await keeperOn({ ...clock, step: dropper, from: { room: "t", x: gt.x + 300, y: gt.y + 29 * CELL.h } });
    const t = await windowView(k, "t", top, { focused: true, grid: gt, frame: frameOf(top) });
    const b1 = await windowView(k, "b1", low, { grid: gl, frame: frameOf(low) });
    const b2 = await windowView(k, "b2", low, { grid: gl, frame: frameOf(low) });
    await focus(b1, true);
    await focus(b1, false);
    clock.advance(500);
    await t.flushed();
    expect(t.last("cat")).toMatchObject({ room: "t" });
    // the window below shows its other tab
    await focus(b2, true);
    await focus(b2, false);
    clock.advance(500);
    go = true;
    for (let i = 0; i < 30; i++) clock.advance(100);
    await t.flushed();
    expect(t.all("cat").some((c) => c.room === "b1")).toBe(false);
    expect(t.last("cat")).toMatchObject({ room: "b2", y: gl.y + 29 * CELL.h });
  });

  test("rides a ledge up when the frame scrolls", async () => {
    const clock = fakeTime();
    const y = gridA.y + 30 * CELL.h;
    const k = await keeperOn({ ...clock, step: faller, from: { room: "a", x: gridA.x + 100, y } });
    const a = await windowView(k, "a", winA, { ledges: [{ c0: 0, c1: 60, row: 30 }], focused: true });
    clock.advance(500);
    await until(() => a.last("cat"));
    expect(a.last("cat").y).toBe(y);
    a.send({ type: "ledges", ledges: [{ c0: 0, c1: 60, row: 28 }], keepOut: [], scrolled: 2 });
    await a.synced();
    clock.advance(500);
    await until(() => a.last("cat").y !== y);
    expect(a.last("cat").y).toBe(y - 40);
  });

  test("Final review C1: a default-renderer frame shorter than the terminal is the room's floor", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { room: "a", x: gridA.x + 100, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    a.send({ type: "ledges", ledges: [], keepOut: [], floor: 30 });
    await a.synced();
    clock.advance(500);
    await until(() => a.last("cat")?.y === gridA.y + 30 * CELL.h);
    // the frame grows past the terminal: the grid's bottom again, and the cat drops to it
    a.send({ type: "ledges", ledges: [], keepOut: [], floor: 90 });
    await a.synced();
    for (let i = 0; i < 40 && a.last("cat").y !== FLOOR; i++) {
      clock.advance(100);
      await sleep(1);
    }
    expect(a.last("cat").y).toBe(FLOOR);
  });

  test("starts from the last cat message", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { type: "cat", seq: 9, room: "b", x: 1500, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    clock.advance(200); // B isn't back yet: it waits for it
    await a.flushed();
    expect(a.last("cat")).toBe(null);
    const b = await windowView(k, "b", winB);
    clock.advance(100);
    await until(() => b.last("cat"));
    expect(b.last("cat")).toMatchObject({ room: "b", x: 1500, y: FLOOR });
  });

  test("Final review I4: the old keeper's window gone, the cat goes on where it was", async () => {
    // "k" was the old keeper's own window, closed with it: the cat was over B
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { type: "cat", seq: 9, room: "k", x: gridB.x + 300, y: FLOOR, facing: "left" } });
    const a = await windowView(k, "a", winA, { focused: true });
    const b = await windowView(k, "b", winB);
    clock.advance(500); // it waits a moment for "k"
    await a.flushed();
    expect(a.last("cat")).toBe(null);
    clock.advance(1000);
    await until(() => b.last("cat"));
    expect(b.last("cat")).toMatchObject({ room: "b", x: gridB.x + 300, y: FLOOR, facing: "left" });
    expect(b.last("trace")).toBe(null);
  });

  test("Final review I4: just past a room's side, the cat is put back inside it", async () => {
    const clock = fakeTime();
    const right = gridB.x + 126 * CELL.w; // B's grid ends here
    const k = await keeperOn({ ...clock, step: faller, from: { type: "cat", seq: 9, room: "k", x: right - 20, y: FLOOR } });
    await windowView(k, "a", winA, { focused: true });
    const b = await windowView(k, "b", winB);
    clock.advance(1500);
    await until(() => b.last("cat"));
    expect(b.last("cat")).toMatchObject({ room: "b", x: right - 64, y: FLOOR });
  });

  test("Final review I4: far from every room, the cat comes through the door by the side nearest where it was", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock, step: faller, from: { type: "cat", seq: 9, room: "k", x: 9000, y: FLOOR } });
    const a = await windowView(k, "a", winA, { focused: true });
    clock.advance(1500);
    await until(() => a.last("cat"));
    // in by A's right side, facing in
    expect(a.last("cat")).toMatchObject({ room: "a", x: gridA.x + 126 * CELL.w - 64, y: FLOOR, facing: "left" });
  });

  test("commands reach the brain", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock });
    const a = await windowView(k, "a", winA, { focused: true });
    clock.advance(100);
    a.send({ type: "command", name: "name", arg: "Mochi" });
    await a.synced();
    clock.advance(100);
    await until(() => a.last("status")?.inner?.name === "Mochi");
    expect(a.last("status")).toMatchObject({ holding: true, mode: "lively", room: { id: "a", title: "a-title" } });
    a.send({ type: "command", name: "pet" });
    await a.synced();
    clock.advance(100);
    await until(() => a.last("status")?.inner?.counts?.pets === 1);
  });

  test("the cat's window speaks to the brain in room pixels, and hears back in desktop pixels", async () => {
    const clock = fakeTime();
    const heard = [];
    const listener = (state, dt, senses) => {
      heard.push({ ...senses, prompt: state.world.prompt });
      const render = { ...drawn(state), effects: [{ glyph: "!", dx: 10, dy: 4, ttl: 1 }], props: [{ kind: "yarn", x: 100, y: 200 }], dust: [{ x: 50, y: 60, vx: 3 }] };
      return { state, behavior: "sit", render };
    };
    const k = await keeperOn({ ...clock, step: listener });
    const a = await windowView(k, "a", winA, { focused: true });
    const b = await windowView(k, "b", winB);
    clock.advance(100);
    await until(() => a.last("cat"));
    a.send({ type: "senses", snapshot: { status: "working", typing: { length: 5, cursor: 3 } } });
    a.send({ type: "ledges", ledges: [], keepOut: [], prompt: { col: 8 } });
    a.send({ type: "moment", moment: { type: "tool", phase: "start", name: "Bash" } });
    a.send({ type: "pointer", action: "spot", x: gridA.x + 300, y: gridA.y + 400 });
    b.send({ type: "moment", moment: { type: "tool", phase: "start", name: "Read" } }); // not where the cat is
    b.send({ type: "waiting", waiting: true });
    await a.synced();
    await b.synced();
    clock.advance(100);
    const moments = heard.flatMap((s) => s.moments);
    expect(heard.at(-1)).toMatchObject({ snapshot: { status: "working", typing: { length: 5, cursor: 30 } }, mode: "lively", reducedMotion: false, prompt: { x: 80 } });
    expect(moments.filter((m) => m.type === "tool")).toEqual([{ type: "tool", phase: "start", name: "Bash" }]);
    expect(moments).toContainEqual({ type: "interact", action: "spot", x: 300, y: 400 });
    expect(moments.findLast((m) => m.type === "house")).toEqual({ type: "house", waitingElsewhere: { id: "b", side: "right", hops: 1 }, focusedElsewhere: null });
    const cat = a.last("cat");
    expect(cat.effects).toEqual([{ glyph: "!", x: cat.x + 10, y: cat.y - 64 + 4 }]);
    expect(cat.props).toEqual([{ kind: "yarn", x: gridA.x + 100, y: gridA.y + 200 }]);
    expect(cat.dust).toEqual([{ x: gridA.x + 50, y: gridA.y + 60 }]);
  });

  test("three failures in a minute stop the keeper", async () => {
    const clock = fakeTime();
    const env = { CLAUDE_CONFIG_DIR: tmp("keeper-cfg-"), XDG_RUNTIME_DIR: tmp("keeper-run-") };
    const broken = () => {
      throw new Error("a broken brain");
    };
    expect(keeperAllowed(env, clock.now)).toBe(true);
    for (let i = 1; i <= 3; i++) {
      const k = await keeperOn({ ...clock, env, step: broken });
      const a = await windowView(k, "a", winA, { focused: true });
      const closed = new Promise((r) => a.sock.once("close", r));
      clock.advance(100);
      await closed;
      expect(k.server.listening).toBe(false);
      expect(keeperAllowed(env, clock.now)).toBe(i < 3);
      clock.advance(1000);
    }
    expect(fs.readFileSync(path.join(env.XDG_RUNTIME_DIR, "meowcode", "cat-failures"), "utf8").trim().split("\n")).toHaveLength(3);
    expect(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR, "meowcode", "cat.log"), "utf8")).toContain("a broken brain");
    expect(fs.existsSync(path.join(env.CLAUDE_CONFIG_DIR, "meowcode", "pet.json"))).toBe(true); // saved on the way down
    // Final review I5: the third failure stops the cat for the login, a minute later too
    expect(catStopped(env)).toBe(true);
    expect(fs.statSync(path.join(env.XDG_RUNTIME_DIR, "meowcode")).mode & 0o777).toBe(0o700);
    clock.advance(60_000);
    expect(keeperAllowed(env, clock.now)).toBe(false);
    clearCatStop(env);
    expect(catStopped(env)).toBe(false);
    expect(keeperAllowed(env, clock.now)).toBe(true);
    // without $XDG_RUNTIME_DIR failures can't be counted: no keeper
    expect(keeperAllowed({ CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR }, clock.now)).toBe(false);
  });

  test("a keeper that can't start fails the same way", async () => {
    const clock = fakeTime();
    const env = { CLAUDE_CONFIG_DIR: tmp("keeper-cfg-"), XDG_RUNTIME_DIR: tmp("keeper-run-") };
    const k = await keeperOn({
      ...clock,
      env,
      mode: () => {
        throw new Error("no setting");
      },
    });
    expect(k.server.listening).toBe(false);
    expect(fs.readFileSync(path.join(env.XDG_RUNTIME_DIR, "meowcode", "cat-failures"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR, "meowcode", "cat.log"), "utf8")).toContain("no setting");
  });

  test("saves pet.json on stop", async () => {
    const clock = fakeTime();
    const k = await keeperOn({ ...clock });
    const a = await windowView(k, "a", winA, { focused: true });
    a.send({ type: "command", name: "name", arg: "Pip" });
    await a.synced();
    clock.advance(100);
    const closed = new Promise((r) => a.sock.once("close", r));
    k.keeper.stop();
    await closed;
    const saved = JSON.parse(fs.readFileSync(path.join(k.env.CLAUDE_CONFIG_DIR, "meowcode", "pet.json"), "utf8"));
    expect(saved).toMatchObject({ name: "Pip", lastSeen: clock.now() });
  });
});
