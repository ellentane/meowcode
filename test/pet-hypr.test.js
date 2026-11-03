// Window geometry from Hyprland (meow-pet/hypr.js): which window a session is in, its neighbors,
// and the event socket. Uses a recording of the real layout: two kitty windows side by side on
// workspace 1 (one kitty process, pid shared). Imports the generated tree (MEOWCODE_SRC=...).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/hypr.js`);
const suite = present ? describe : describe.skip;
const { findWindow, handshake, neighbors, watchHypr, toRow, cellSize, readMonitors, liveHypr } = present ? await import(`${SRC}/meow-pet/hypr.js`) : {};

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/hypr-clients-two-kitty.json", import.meta.url), "utf8"));
const withTitle = (clients, i, title) => clients.map((c, j) => (j === i ? { ...c, title } : c));
const cell = { w: 10, h: 21 };

suite("neighbors", () => {
  test("the two kitty windows are each other's neighbors", () => {
    const [a, b] = fixture;
    expect(neighbors(fixture, a, { cellPx: cell, at: { y_px: 800 } }).right).toBe(b);
    expect(neighbors(fixture, a, { cellPx: cell, at: { y_px: 800 } }).left).toBe(null);
    expect(neighbors(fixture, b, { cellPx: cell, at: { y_px: 800 } }).left).toBe(a);
  });
  test("windows on another workspace, or not overlapping at the cat's height, are not neighbors", () => {
    const [a, b] = fixture;
    const moved = fixture.map((c) => (c === b ? { ...b, workspace: { id: 2, name: "2" } } : c));
    expect(neighbors(moved, a, { cellPx: cell, at: { y_px: 800 } }).right).toBe(null);
    const short = fixture.map((c) => (c === b ? { ...b, size: [b.size[0], 500] } : c));
    expect(neighbors(short, a, { cellPx: cell, at: { y_px: 800 } }).right).toBe(null);
    expect(neighbors(short, a, { cellPx: cell, at: { y_px: 300 } }).right).toEqual(short[1]);
  });
  test("a window further than two cells away is not a neighbor", () => {
    const [a, b] = fixture;
    const far = fixture.map((c) => (c === b ? { ...b, at: [b.at[0] + 30, b.at[1]] } : c));
    expect(neighbors(far, a, { cellPx: cell, at: { y_px: 800 } }).right).toBe(null);
  });
  test("hidden windows are not neighbors", () => {
    const [a, b] = fixture;
    const hidden = fixture.map((c) => (c === b ? { ...b, hidden: true } : c));
    expect(neighbors(hidden, a, { cellPx: cell, at: { y_px: 800 } }).right).toBe(null);
  });
});

suite("finding the window", () => {
  test("the window is found by its title token even when windows share a pid", () => {
    expect(findWindow({ clients: withTitle(fixture, 1, "meowcat-7f3a"), token: "meowcat-7f3a" }).at).toEqual([1285, 51]);
    expect(findWindow({ clients: fixture, token: "meowcat-7f3a" })).toBe(null);
  });
  test("the handshake sets the title, polls until the token shows, and restores the title", async () => {
    const titles = [];
    let polls = 0;
    const got = await handshake({
      setTitle: (t) => titles.push(t),
      readClients: async () => (++polls >= 3 ? withTitle(fixture, 1, "meowcat-ab12") : fixture),
      token: "meowcat-ab12",
      sleep: async () => {},
    });
    expect(got.at).toEqual([1285, 51]);
    expect(polls).toBe(3);
    expect(titles).toEqual(["meowcat-ab12", null]);
  });
  test("a handshake that never sees the token gives up after five polls", async () => {
    let polls = 0;
    const titles = [];
    const got = await handshake({ setTitle: (t) => titles.push(t), readClients: async () => (polls++, fixture), token: "nope", sleep: async () => {} });
    expect(got).toBe(null);
    expect(polls).toBe(5);
    expect(titles.at(-1)).toBe(null);
  });
  test("a handshake whose hyprctl fails gives up quietly", async () => {
    const got = await handshake({ setTitle: () => {}, readClients: async () => { throw new Error("no hyprctl"); }, token: "x", sleep: async () => {} });
    expect(got).toBe(null);
  });
});

suite("cells and pixels", () => {
  test("pixel heights convert between different cell sizes", () => {
    expect(toRow(851, { at: [6, 51] }, { w: 10, h: 20 })).toBe(40);
  });
  test("cell size is the window's size over the session's columns and rows", () => {
    expect(cellSize(fixture[0], { columns: 127, rows: 73 })).toEqual({ w: 1269 / 127, h: 1543 / 73 });
    expect(cellSize(fixture[0], { columns: 0, rows: 73 })).toBe(null);
  });
});

suite("monitors", () => {
  test("hyprctl's monitors come back as a list, and nothing without Hyprland", async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "hyprctl-"));
    try {
      fs.writeFileSync(path.join(bin, "hyprctl"), `#!/bin/sh\n[ "$*" = "-j monitors" ] && echo '[{"id":0,"scale":1.5,"activeWorkspace":{"id":1,"name":"1"}}]'\n`, { mode: 0o755 });
      const env = { PATH: `${bin}:${process.env.PATH}`, HYPRLAND_INSTANCE_SIGNATURE: "sig1" };
      expect(await readMonitors(env)).toEqual([{ id: 0, scale: 1.5, activeWorkspace: { id: 1, name: "1" } }]);
      expect(await readMonitors({ PATH: env.PATH })).toBe(null);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

suite("the event socket", () => {
  test("window and workspace events arrive; others are ignored; stop closes it", async () => {
    const run = fs.mkdtempSync(path.join(os.tmpdir(), "hypr-"));
    try {
      fs.mkdirSync(path.join(run, "hypr", "sig1"), { recursive: true });
      const sock = path.join(run, "hypr", "sig1", ".socket2.sock");
      let client;
      const server = net.createServer((c) => {
        client = c;
        c.write("movewindowv2>>abc,1,1\nactivewindow>>kitty,hello\nwindowtitle>>abc\nmonitoradded>>DP-1\nworkspace>>2\nfullscreen>>1\nchangefloatingmode>>abc,1\n");
      });
      await new Promise((r) => server.listen(sock, r));
      const got = [];
      const stop = watchHypr((e) => got.push(e), { env: { XDG_RUNTIME_DIR: run, HYPRLAND_INSTANCE_SIGNATURE: "sig1" } });
      for (let i = 0; i < 50 && got.length < 5; i++) await new Promise((r) => setTimeout(r, 10));
      // Review I4: focus and title changes (every window's, many a second) don't refresh geometry
      expect(got.map((e) => e.type)).toEqual(["movewindow", "monitoradded", "workspace", "fullscreen", "changefloatingmode"]);
      expect(got[2].data).toBe("2");
      stop();
      await new Promise((r) => setTimeout(r, 20));
      expect(client.destroyed || client.readableEnded).toBe(true);
      server.close();
    } finally {
      fs.rmSync(run, { recursive: true, force: true });
    }
  });
  test("without Hyprland nothing connects", () => {
    const stop = watchHypr(() => {}, { env: {} });
    expect(typeof stop).toBe("function");
    stop();
  });
});

// liveHypr with a fake desktop: `clients` is what hyprctl lists, the terminal's title shows up in
// it as the session's window's title, and time passes only through `pass`
function fakeDesktop(clients) {
  const desk = { clients, title: null, events: null, timers: [] };
  desk.read = {
    clients: async () => desk.clients.map((c, i) => (i === desk.mine && desk.title ? { ...c, title: desk.title } : c)),
    monitors: async () => [{ id: 0, scale: 1, activeWorkspace: { id: 1 } }],
  };
  // the terminal: the title stack pushed and popped around the token
  desk.write = (s) => {
    const set = /\x1b\]2;([^\x07]*)\x07/.exec(s);
    if (set) desk.title = set[1];
    else if (s === "\x1b[23;2t") desk.title = null;
  };
  desk.watch = (fn) => ((desk.events = fn), () => {});
  desk.schedule = (fn, ms) => {
    const t = { ms, fn, live: true };
    desk.timers.push(t);
    return () => (t.live = false);
  };
  // runs the timers due within ms (in order), letting the handshake's promises settle
  desk.pass = async (ms) => {
    let left = ms;
    for (;;) {
      const due = desk.timers.filter((t) => t.live).sort((a, b) => a.ms - b.ms)[0];
      if (!due || due.ms > left) break;
      left -= due.ms;
      desk.timers.forEach((t) => (t.ms -= due.ms));
      due.live = false;
      due.fn();
      await sleep(5);
    }
    desk.timers.forEach((t) => (t.ms -= left));
    await sleep(5);
  };
  desk.start = (onChange = () => {}) =>
    liveHypr({ env: { HYPRLAND_INSTANCE_SIGNATURE: "sig" }, write: desk.write, onChange, read: desk.read, watch: desk.watch, schedule: desk.schedule, sleep: async () => {} });
  return desk;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

suite("the session's window", () => {
  test("a handshake that finds nothing is tried again later, and the window is found once its title shows", async () => {
    const desk = fakeDesktop(fixture);
    desk.mine = -1; // the terminal ignores the title for now
    const h = desk.start();
    await sleep(10);
    expect(h.window()).toBe(null);
    desk.mine = 1;
    await desk.pass(2000);
    expect(h.window()?.address).toBe(fixture[1].address);
    expect(desk.title).toBe(null); // restored
    h.stop();
  });

  test("a terminal that never shows the title: lost after two handshakes, given up after four, and find() starts over", async () => {
    const desk = fakeDesktop(fixture);
    desk.mine = -1;
    let changes = 0;
    const h = desk.start(() => changes++);
    await sleep(10);
    expect(h.lost()).toBe(false);
    await desk.pass(2000);
    expect(h.lost()).toBe(true);
    expect(changes).toBeGreaterThan(0); // the session is told, so it can place the window without Hyprland
    const titles = () => desk.timers.filter((t) => t.live).length;
    await desk.pass(60_000);
    expect(titles()).toBe(0); // no title flashing forever
    desk.mine = 1;
    h.find();
    expect(h.lost()).toBe(false);
    await sleep(10);
    expect(h.window()?.address).toBe(fixture[1].address);
    h.stop();
  });

  test("when the window it knew closes, it looks for its window again", async () => {
    const desk = fakeDesktop(fixture);
    desk.mine = 0;
    let changes = 0;
    const h = desk.start(() => changes++);
    await sleep(10);
    expect(h.window()?.address).toBe(fixture[0].address);
    // the session moved to the other window (a background session attached elsewhere), the old one closed
    desk.clients = [fixture[1]];
    desk.mine = 0;
    desk.events({ type: "closewindow", data: fixture[0].address.slice(2) });
    await desk.pass(100);
    await sleep(10);
    expect(h.window()?.address).toBe(fixture[1].address);
    expect(changes).toBeGreaterThan(1);
    h.stop();
  });

  test("refresh() reads the window again: a resize Hyprland says nothing about", async () => {
    const desk = fakeDesktop(fixture);
    desk.mine = 0;
    let changes = 0;
    const h = desk.start(() => changes++);
    await sleep(10);
    const before = changes;
    desk.clients = fixture.map((c, i) => (i === 0 ? { ...c, size: [c.size[0] - 200, c.size[1]] } : c));
    h.refresh();
    h.refresh(); // one read for both
    await desk.pass(100);
    await sleep(10);
    expect(h.window().size[0]).toBe(fixture[0].size[0] - 200);
    expect(changes).toBe(before + 1);
    h.stop();
  });

  test("find() forgets the window and looks again: attached to another window, the session is in that one", async () => {
    const desk = fakeDesktop(fixture);
    desk.mine = 0;
    const h = desk.start();
    await sleep(10);
    desk.mine = 1;
    h.find();
    expect(h.window()).toBe(null);
    await sleep(10);
    expect(h.window()?.address).toBe(fixture[1].address);
    h.stop();
  });
});
