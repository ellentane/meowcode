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
    await b.flushed();
    // the crossing step is drawn where it left A; the next is over the margin, half on B's text
    const [left, inB] = b.all("cat").filter((c) => c.room === "b");
    expect(left.x + 32).toBeGreaterThanOrEqual(ga.x + 122 * CELL.w - 1);
    expect(inB.x + 32).toBeGreaterThan(gb.x);
    expect(inB.x).toBeLessThan(gb.x);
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
    expect(moments.findLast((m) => m.type === "house")).toEqual({ type: "house", waitingElsewhere: { id: "b", side: "right" }, focusedElsewhere: null });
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
