// A session's link to the one cat (meow-pet/view-link.js) and the facade over it (runtime.js):
// whoever binds the socket runs the keeper, every session connects to it as a view, and when the
// keeper goes away another session takes over from the last cat it saw. Real sockets on a unique
// abstract name per test and real time. The windows are the recording of two kitty windows side by
// side, with cells of 10x20 px. Imports the generated tree (MEOWCODE_SRC=...).
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/view-link.js`);
const suite = present ? describe : describe.skip;
const { connectCat } = present ? await import(`${SRC}/meow-pet/view-link.js`) : {};
const { startCat } = present ? await import(`${SRC}/meow-pet/runtime.js`) : {};
const { startKeeper } = present ? await import(`${SRC}/meow-pet/keeper.js`) : {};
const { PROTOCOL, socketPath } = present ? await import(`${SRC}/meow-pet/wire.js`) : {};
const { createSenseHub } = present ? await import(`${SRC}/meow-pet/senses.js`) : {};
const { gridOf } = present ? await import(`${SRC}/meow-pet/world.js`) : {};
const { stepBody } = present ? await import(`${SRC}/meow-pet/body.js`) : {};
const { createKittyView } = present ? await import(`${SRC}/meow-pet/kitty-view.js`) : {};
const { palette, place } = present ? await import(`${SRC}/meow-pet/neko.js`) : {};

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/hypr-clients-two-kitty.json", import.meta.url), "utf8"));
const [winA, winB] = fixture;
const CELL = { w: 10, h: 20 };
const LAYOUT = { columns: 126, rows: 77, cell: CELL };
const far = { ...winB, address: "0xfar", at: [9000, 51] }; // no neighbour of A or B

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 1000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(2);
  }
}

const dirs = [];
const links = [];
const runtimes = [];
const servers = [];
const keepers = [];
const tmp = (p) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (runtimes.length) runtimes.pop().stop();
  while (links.length) links.pop().stop();
  while (keepers.length) keepers.pop().stop();
  while (servers.length) servers.pop().close();
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});
const envFor = () => ({ CLAUDE_CONFIG_DIR: tmp("link-cfg-"), XDG_RUNTIME_DIR: tmp("link-run-"), HOME: "/nonexistent" });
const uniqueName = () => `\0meow-link-test-${process.pid}-${Math.random().toString(36).slice(2)}`;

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

// The keepers the links start, and which of them still run.
function keeperStarter(opts = {}) {
  const live = new Set();
  const all = [];
  const start = (o) => {
    const k = startKeeper({ seed: 1, mode: () => "lively", step: faller, ...o, ...opts });
    const stop = k.stop;
    k.stop = () => {
      live.delete(k);
      stop();
    };
    live.add(k);
    all.push(k);
    return k;
  };
  return { start, live, all };
}

function link(name, keep, env, id, opts = {}) {
  const l = connectCat({ env, id, path: name, startKeeper: keep.start, ...opts });
  links.push(l);
  const got = [];
  for (const type of ["cat", "trace", "status"]) l.on(type, (m) => got.push(m));
  return { id, l, got, last: (type) => got.findLast((m) => m.type === type) ?? null, all: (type) => got.filter((m) => m.type === type) };
}
// what a view says about its window: hello, the window, its ledges and its focus
function show(v, client, { focused = false, ledges = [] } = {}) {
  v.l.send("hello", { id: v.id, title: `${v.id}-title`, renderer: "fullscreen", cell: CELL, reducedMotion: false });
  v.l.send("window", { rect: { at: client.at, size: client.size }, grid: gridOf(client, 1, LAYOUT), address: client.address, workspace: 1, shown: true });
  v.l.send("ledges", { ledges, keepOut: [] });
  v.l.send("focus", { focused });
}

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
// Hyprland as a session sees it: its own window, and no monitors (scale 1, shown)
const hyprOf = (client) => ({ window: () => client, monitors: () => [] });

// a socket file nobody listens on, as a crashed keeper leaves it
function staleSocket(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const r = Bun.spawnSync(["python3", "-c", "import socket, sys; s = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()", file]);
  if (r.exitCode !== 0 || !fs.statSync(file).isSocket()) throw new Error("no stale socket");
}
const refuses = (file) =>
  new Promise((resolve) => {
    const s = net.createConnection(file);
    s.once("connect", () => (s.destroy(), resolve(false)));
    s.once("error", (e) => resolve(e.code === "ECONNREFUSED"));
  });

suite("the socket file", () => {
  test("Final review I6: its directory is made the user's alone (0700), even one that was there", async () => {
    const env = envFor();
    const file = socketPath(env);
    const keep = keeperStarter();
    const a = link(file, keep, env, "a");
    show(a, winA, { focused: true });
    await until(() => a.last("status"));
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    a.l.stop();
    // a directory left open by something else is closed up when it is next used
    const env2 = envFor();
    fs.mkdirSync(path.join(env2.XDG_RUNTIME_DIR, "meowcode"), { mode: 0o755 });
    fs.chmodSync(path.join(env2.XDG_RUNTIME_DIR, "meowcode"), 0o755);
    const b = link(socketPath(env2), keeperStarter(), env2, "b");
    show(b, winA, { focused: true });
    await until(() => b.last("status"));
    expect(fs.statSync(path.join(env2.XDG_RUNTIME_DIR, "meowcode")).mode & 0o777).toBe(0o700);
  });

  test("Final review I6: a stale socket file is taken over at once, and the lock goes with it", async () => {
    const env = envFor();
    const file = socketPath(env);
    staleSocket(file);
    expect(await refuses(file)).toBe(true);
    const keep = keeperStarter();
    const started = Date.now();
    const a = link(file, keep, env, "a");
    show(a, winA, { focused: true });
    await until(() => a.last("status"));
    expect(Date.now() - started).toBeLessThan(1000); // not the 2 s retry
    expect(keep.all).toHaveLength(1);
    expect(await refuses(file)).toBe(false);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  test("Final review I6: sessions finding a stale socket at once make one keeper", async () => {
    // a refused connection is heard 30 ms late, so the sessions all find the file dead before any
    // of them has bound it again: without the lock each would remove the last one's and bind
    const slow = {
      ...net,
      createConnection(where) {
        const s = net.createConnection(where);
        const emit = s.emit.bind(s);
        s.emit = (event, ...args) => (event === "error" || event === "close" ? (setTimeout(() => emit(event, ...args), 30), true) : emit(event, ...args));
        return s;
      },
    };
    for (let round = 0; round < 5; round++) {
      const env = envFor();
      const file = socketPath(env);
      staleSocket(file);
      const keep = keeperStarter();
      const views = ["a", "b", "c"].map((id) => link(file, keep, env, id, { net: slow }));
      views.forEach((v, i) => show(v, [winA, winB, far][i], { focused: i === 0 }));
      await until(() => views.every((v) => v.last("status")), 3000);
      await sleep(100);
      expect(keep.all).toHaveLength(1);
      expect(keep.all[0].views().map((v) => v.id).sort()).toEqual(["a", "b", "c"]);
      while (links.length) links.pop().stop();
    }
  });

  test("Final review I6: a lock left by a crash is stale after 2 s", async () => {
    const env = envFor();
    const file = socketPath(env);
    staleSocket(file);
    fs.writeFileSync(`${file}.lock`, "12345.crashed");
    const old = new Date(Date.now() - 5000);
    fs.utimesSync(`${file}.lock`, old, old);
    const keep = keeperStarter();
    const a = link(file, keep, env, "a");
    show(a, winA, { focused: true });
    await until(() => a.last("status"));
    expect(keep.all).toHaveLength(1);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });
});

suite("the link", () => {
  test("the first session keeps, the next connects", async () => {
    const keep = keeperStarter();
    const env = envFor();
    const name = uniqueName();
    const a = link(name, keep, env, "a");
    show(a, winA, { focused: true });
    await until(() => a.last("status"));
    const b = link(name, keep, env, "b");
    show(b, winB);
    await until(() => b.last("status"));
    expect(keep.all).toHaveLength(1);
    expect(keep.all[0].views().map((v) => v.id).sort()).toEqual(["a", "b"]);
    await until(() => a.last("cat") && b.last("cat"));
    expect(b.last("cat").room).toBe("a");
  });

  test("takeover keeps one cat at the last position", async () => {
    const keep = keeperStarter({ step: runner });
    const env = envFor();
    const name = uniqueName();
    const k = link(name, keep, env, "k");
    show(k, far);
    await until(() => keep.live.size === 1);
    const first = keep.all[0];
    const b = link(name, keep, env, "b");
    show(b, winA, { focused: true });
    const c = link(name, keep, env, "c");
    show(c, winB);
    await until(() => b.all("cat").length >= 5); // walking
    k.l.stop();
    await until(() => keep.live.size === 1 && !keep.live.has(first), 200);
    await sleep(100);
    expect(keep.all).toHaveLength(2);
    expect(keep.live.size).toBe(1);
    // the new keeper's cats start again at seq 1
    await until(() => b.all("cat").some((m, i, all) => i > 0 && m.seq < all[i - 1].seq));
    const cats = b.all("cat");
    const at = cats.findIndex((m, i) => i > 0 && m.seq < cats[i - 1].seq);
    const before = cats[at - 1];
    const after = cats[at];
    expect(after.room).toBe(before.room);
    expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(4);
    expect(after.y).toBe(before.y);
  });

  test("Final review I4: the keeper's own window holding the cat closes, and the cat goes on where it was", async () => {
    const keep = keeperStarter({ step: runner });
    const gridA = gridOf(winA, 1, LAYOUT);
    const wall = gridA.x + 126 * CELL.w - 64; // it runs to A's right side and stays there
    // the first keeper starts the cat near that side; the next one starts from what it was told
    const start = keep.start;
    keep.start = (o) => start(keep.all.length ? o : { ...o, from: { room: "k", x: wall - 100, y: gridA.y + 77 * CELL.h } });
    const env = envFor();
    const name = uniqueName();
    // two tabs of window A: the keeper's, looked at and holding the cat, and another
    const k = link(name, keep, env, "k");
    show(k, winA, { focused: true });
    await until(() => keep.live.size === 1);
    const first = keep.all[0];
    const t = link(name, keep, env, "t");
    show(t, winA);
    await until(() => t.last("cat")?.x === wall, 5000);
    expect(t.last("cat").room).toBe("k");
    const seen = t.all("cat").length;
    k.l.stop();
    t.l.send("focus", { focused: true }); // the tab left is the one looked at now
    await until(() => keep.live.size === 1 && !keep.live.has(first), 500);
    // the new keeper's cats: where it was, not the middle of the window
    await until(() => t.all("cat").length > seen && t.last("cat").room === "t", 3000);
    const after = t.all("cat").slice(seen);
    expect(after.every((m) => m.x === wall)).toBe(true);
    expect(t.last("cat")).toMatchObject({ room: "t", x: wall });
  }, 15_000);

  test("re-sends its state after reconnecting", async () => {
    const env = envFor();
    const name = uniqueName();
    const gridA = gridOf(winA, 1, LAYOUT);
    const onLedge = { room: "a", x: gridA.x + 200, y: gridA.y + 30 * CELL.h };
    // a keeper the test runs, which the link joins
    const server = net.createServer();
    servers.push(server);
    await new Promise((resolve) => server.listen(name, resolve));
    const old = startKeeper({ server, env, seed: 1, mode: () => "lively", step: faller, from: onLedge });
    keepers.push(old);
    const keep = keeperStarter();
    const a = link(name, keep, env, "a");
    show(a, winA, { focused: true, ledges: [{ c0: 10, c1: 40, row: 30 }] });
    await until(() => a.last("cat"));
    expect(a.last("cat")).toMatchObject({ room: "a", x: onLedge.x, y: onLedge.y });
    old.stop();
    await until(() => keep.live.size === 1);
    const view = () => keep.all[0].views().find((v) => v.id === "a");
    await until(() => view()?.heard === 4);
    expect(view()).toMatchObject({ address: winA.address, shown: true, focused: true, room: true });
    // the cat stays on the ledge: the new keeper has it too
    const seen = a.all("cat").length;
    await until(() => a.all("cat").length > seen);
    await sleep(300);
    expect(a.last("cat")).toMatchObject({ room: "a", y: onLedge.y });
  });

  test("another protocol version keeps to itself", async () => {
    const env = envFor();
    const mine = socketPath(env);
    const other = mine.replace(`-v${PROTOCOL}.`, "-v2.");
    fs.mkdirSync(path.dirname(mine), { recursive: true, mode: 0o700 });
    expect(other).not.toBe(mine);
    let joined = 0;
    const server = net.createServer((s) => {
      joined++;
      s.destroy();
    });
    servers.push(server);
    await new Promise((resolve) => server.listen(other, resolve));
    const keep = keeperStarter();
    const a = link(mine, keep, env, "a");
    show(a, winA, { focused: true });
    await until(() => a.last("status"));
    expect(keep.all).toHaveLength(1);
    expect(joined).toBe(0);
  });

  test("the hub's moments reach the keeper", async () => {
    const heard = [];
    const listener = (state, dt, senses) => {
      heard.push(...senses.moments);
      return faller(state, dt);
    };
    const keep = keeperStarter({ step: listener });
    const env = envFor();
    const name = uniqueName();
    const k = link(name, keep, env, "k");
    await until(() => keep.live.size === 1);
    const hub = createSenseHub();
    const rt = startCat({ env, interactive: true, config: {}, hub, hypr: null, socket: name });
    runtimes.push(rt);
    rt.setScreen({ columns: 126, rows: 77, renderer: "fullscreen", reducedMotion: false, cell: CELL });
    await until(() => rt.render());
    expect(k.last("cat").room).toBe(rt.render().room);
    hub.feed({ type: "tool", phase: "start", name: "Bash" });
    await until(() => heard.some((m) => m.type === "tool"));
    expect(heard.filter((m) => m.type === "tool")).toEqual([{ type: "tool", phase: "start", name: "Bash" }]);
  });

  test("Final review I3: while the cat crosses, both windows draw it, each its own slice, and only its room answers the pointer", async () => {
    const env = envFor();
    const name = uniqueName();
    const clock = fakeTime();
    const common = { env, interactive: true, config: {}, socket: name, now: clock.now, schedule: clock.schedule, seed: 1, step: runner };
    const a = startCat({ ...common, hub: createSenseHub(), hypr: hyprOf(winA) });
    runtimes.push(a);
    a.setScreen({ columns: 126, rows: 77, renderer: "fullscreen", reducedMotion: false, cell: CELL });
    a.setLedges({ ledges: [], keepOut: [] });
    const hubB = createSenseHub();
    const b = startCat({ ...common, hub: hubB, hypr: hyprOf(winB) });
    runtimes.push(b);
    b.setScreen({ columns: 126, rows: 77, renderer: "fullscreen", reducedMotion: false, cell: CELL });
    b.setLedges({ ledges: [], keepOut: [] });
    hubB.feed({ type: "focus", focused: false });
    const right = a.grid().x + a.grid().cols * CELL.w; // A's grid ends here; B's starts 19 px on
    let both = null;
    for (let i = 0; i < 400 && !both; i++) {
      clock.advance(50);
      await sleep(3);
      const [ca, cb] = [a.render(), b.render()];
      if (ca && cb && ca.x < right && ca.x + 64 > b.grid().x) both = ca;
      // before it reaches B, only A draws it
      if (ca && ca.x + 64 <= b.grid().x) expect(cb).toBe(null);
    }
    expect(both).not.toBe(null);
    expect(b.render()).toEqual(both);
    // one of the two holds it; the other only draws its part
    expect([a.holding(), b.holding()].filter(Boolean)).toHaveLength(1);
    for (const rt of [a, b]) expect(rt.holding()).toBe(rt.status().holding);
    // the window that only draws it doesn't pet it
    expect((b.holding() ? a : b).interact("pet")).toBe(false);
    const pal = palette({ meow_body: "rgb(226,112,214)", subtle: "rgb(120,106,140)" });
    const crop = (rt) => {
      let next = 1;
      const view = createKittyView({ images: { allocate: () => next++, transmit: () => true, free() {} } });
      view.setPalette(pal);
      const out = view.draw({ cat: both, grid: rt.grid(), pos: (c, r) => `\x1b[${r + 1};${c + 1}H` });
      const keys = /\x1b_Ga=p,i=\d+,p=1,([^\x1b]*)\x1b\\/.exec(out)?.[1];
      return keys && Object.fromEntries(keys.split(",").map((kv) => kv.split("=")).map(([k, v]) => [k, Number(v)]));
    };
    const [inA, inB] = [crop(a), crop(b)];
    // A keeps the left part of the picture, B the right, and neither more than the cat's width
    const left = place(both.name, both.x, both.y, both.rise).x;
    expect(inA).toMatchObject({ x: 0, w: right - left });
    expect(inB).toMatchObject({ x: b.grid().x - left });
    expect(inB.x + inB.w).toBe(64);
    expect(inA.w + inB.w).toBeLessThan(64); // the gap between the windows shows neither
  });

  test("a view that throws hides only its own cat", async () => {
    const keep = keeperStarter();
    const env = envFor();
    const name = uniqueName();
    const b = link(name, keep, env, "b");
    show(b, winB);
    await until(() => keep.live.size === 1);
    const hub = createSenseHub();
    const snapshot = hub.snapshot;
    let broken = false;
    hub.snapshot = () => {
      if (broken) throw new Error("a broken view");
      return snapshot();
    };
    const rt = startCat({ env, interactive: true, config: {}, hub, hypr: null, socket: name });
    runtimes.push(rt);
    rt.setScreen({ columns: 126, rows: 77, renderer: "fullscreen", reducedMotion: false, cell: CELL });
    await until(() => rt.render());
    const mine = rt.render().room;
    expect(b.last("cat").room).toBe(mine);
    broken = true;
    expect(() => hub.feed({ type: "status", status: "working" })).not.toThrow();
    expect(rt.render()).toBe(null);
    expect(() => rt.interact("pet")).not.toThrow();
    expect(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR, "meowcode", "cat.log"), "utf8")).toContain("a broken view");
    // its window is gone from the world: the cat goes on in B's once B is looked at
    b.l.send("focus", { focused: true });
    await until(() => b.last("cat").room === "b");
  });
});
