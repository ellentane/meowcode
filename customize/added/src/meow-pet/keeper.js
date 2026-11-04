// The keeper: the one process that runs the cat for every Meowcode window. It owns the brain, the
// clock the brain ticks on and pet.json; the views (one per session, the keeper's own included)
// connect over the socket (wire.js), report their windows, and draw the cat it sends them.
//
// Rooms: every shown window a view reports is a room (world.js), in desktop pixels. Tabs of one
// kitty window share its Hyprland address, and the most recently focused of them is the room; a
// view whose cat is off (ledges null) is no room. The brain works in the room holding the cat, in
// that room's own pixels, and what it draws goes out in desktop pixels.
//
// The cat leaves a room by walking out of an open side into the neighbour there, by dropping
// through the floor into the window right below or climbing out the top into the one right above
// (it falls in through that one's top, or climbs on up onto its floor), or through the door: when
// the room you look at has been focused for DOOR_MS and the cat can't walk there (no way across,
// or it doesn't walk: calm, or reduced motion), when it has been focused for WALK_GRACE_MS and the
// cat hasn't come (not while it is on its way somewhere: visiting, or part way through a floor or
// a top), on /cat come, or when its own room goes away (the view left). Through the door it comes in by the new room's side nearest the old one. The room it left
// gets the paw prints. While its window isn't shown (another workspace, a hidden tab of a group)
// the cat waits there, still, its last cat message marked `away` so no window that is shown where
// it was draws it: switching away and back finds it where it was, and only a window focused for
// DOOR_MS (or /cat come) calls it away.
//
// A keeper taking over starts the cat from the last cat message a view got: in the window it was
// in once that window is back (it waits FROM_WAIT_MS for it); when that window is gone (it was the
// old keeper's own, now closed), where it was in the room there or within a cat's width of it, else
// through the door of the most recently focused room, by the side nearest where it was.
//
// Ticks: every 33 ms while the cat moves or what it shows changes, 333 ms at rest, none while no
// view is focused; a message from a view brings the next tick forward. pet.json is saved every
// 60 s and on stop(). Anything that throws writes one line to meowcode/cat.log, counts a failure
// in $XDG_RUNTIME_DIR/meowcode/cat-failures and closes the socket, so another session takes
// over. The third failure in a minute also writes $XDG_RUNTIME_DIR/meowcode/cat-stopped: while it
// is there no session starts or joins a keeper and none shows a cat, until you log out (the
// runtime dir is a tmpfs) or turn the cat off and on in /config (clearCatStop). keeperAllowed()
// says no while it is there, after three failures in a minute, and when failures can't be counted
// (no $XDG_RUNTIME_DIR: each session keeps its own cat). A view that stops reading (a
// suspended session) is dropped once 256 KiB wait for it; it gets the cat again when it comes back.
//
// Keeper to views:
//   cat    { seq, room, x, y, name, edits, rise, pose, facing, effects: [{ glyph, x, y }],
//            props: [{ kind, x, y }], dust: [{ x, y }], away? }: desktop px, x the box's left, y
//            the foot line; room is the id of the view whose window holds the cat; away: that
//            window isn't shown, the cat waits there
//   trace  { room, side, at, title, name }: the cat left room `room` by `side` ("left", "right",
//            "up", "down"; null: through the door) for the window titled `title`
//   status { holding: true, behavior, inner, mode, room: { id, title } | null }

import fs from "node:fs";
import path from "node:path";
import { createBrain, step as brainStep, setWorld, enter, rng } from "./brain.js";
import { CAT_W, CAT_H } from "./body.js";
import { roomOf, neighbors, stacked, localWorld, toDesktop, toLocal } from "./world.js";
import { loadPet, savePet, petPath, elapse, sanitizeName, sanitizeText } from "./mood.js";
import { readCatMode } from "./settings.js";
import { encode, lines, privateDir } from "./wire.js";

const MOVING_MS = 33;
const RESTING_MS = 333;
const SAVE_MS = 60_000;
const MODE_MS = 2000; // how often the cat's setting is read again
const DOOR_MS = 3000;
const WALK_GRACE_MS = 12_000; // a room the cat could walk to gets it through the door after this
const MAX_QUEUE = 256 * 1024; // bytes waiting for a view that stopped reading
const FROM_WAIT_MS = 1000; // how long a keeper taking over waits for the window the cat was in
const NEAR_ROOM = CAT_W; // px from the cat's middle to a room that takes it where it was
const FAIL_MS = 60_000;
const FAILS = 3;
const MAX_MOMENTS = 64;
const MOMENTS = new Set(["tool", "turn", "submit", "returned", "interact"]);
const POINTER = new Set(["pet", "hold", "drop", "bat", "spot"]);
const INTERACT = new Set(["pet", "play", "treat", "nap", "wake"]);
const QUIET = { status: "idle", blockedOn: null, streaming: false, typing: null, focused: true, away: false, helpers: 0 };

const num = (v) => typeof v === "number" && Number.isFinite(v);
const pos = (v) => num(v) && v > 0;
// a window's own sides in desktop px, { x0, x1 } and its top and bottom { y0, y1 } when given
const frameOf = (f) => (f && num(f.x0) && num(f.x1) ? { x0: f.x0, x1: f.x1, ...(num(f.y0) && num(f.y1) ? { y0: f.y0, y1: f.y1 } : {}) } : null);
const validGrid = (g) => Boolean(g) && num(g.x) && num(g.y) && pos(g.cols) && pos(g.rows) && pos(g.cell?.w) && pos(g.cell?.h);
const cleanLedges = (l) => (Array.isArray(l) ? l.filter((e) => num(e?.c0) && num(e?.c1) && num(e?.row)) : null);
// one window, whatever tab: its Hyprland address, or the view itself without one
const keyOf = (v) => (v.window?.address ? `address:${v.window.address}` : `view:${v.id}`);
// the more recently focused of two views: focused first, then the one focused last
const newer = (a, b) => (a.focused !== b.focused ? a.focused : a.seenAt !== b.seenAt ? a.seenAt > b.seenAt : a.order > b.order);

function realSchedule(fn, ms) {
  const h = setTimeout(fn, ms);
  h.unref?.();
  return () => clearTimeout(h);
}

const failuresFile = (env) => (env.XDG_RUNTIME_DIR ? path.join(env.XDG_RUNTIME_DIR, "meowcode", "cat-failures") : null);
const stopFile = (env) => (env.XDG_RUNTIME_DIR ? path.join(env.XDG_RUNTIME_DIR, "meowcode", "cat-stopped") : null);

// Whether three keeper failures stopped the cat for this login.
export function catStopped(env = process.env) {
  const file = stopFile(env);
  return Boolean(file) && fs.existsSync(file);
}

// Lifts the stop and forgets the failures, so the cat may try again.
export function clearCatStop(env = process.env) {
  for (const file of [stopFile(env), failuresFile(env)]) if (file) fs.rmSync(file, { force: true });
}
function recentFailures(file, t) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .map(Number)
      .filter((at) => at > 0 && t - at < FAIL_MS);
  } catch {
    return [];
  }
}

// False while the cat is stopped, after three keeper failures in the last minute, or without a
// place to count them. `now` is the clock or a time in ms.
export function keeperAllowed(env = process.env, now = Date.now) {
  const file = failuresFile(env);
  if (!file || catStopped(env)) return false;
  return recentFailures(file, typeof now === "function" ? now() : now).length < FAILS;
}

// server: a listening net.Server; from: the last `cat` message a view got, or null; mode() -> the
// cat's setting. `step` replaces the brain and `seed` its randomness in tests.
export function startKeeper({ server, env = process.env, now = Date.now, schedule = realSchedule, step = brainStep, seed, from = null, mode = () => readCatMode(env) }) {
  const started = now();
  const file = petPath(env);
  const random = rng(seed ?? (started ^ process.pid) >>> 0);
  const views = new Set();
  let order = 0;
  let inner = null; // pet.json's, until the brain starts (read below, once failing is set up)
  let brain = null;
  let behavior = null;
  let home = null; // the key of the window holding the cat
  let lastRoom = null; // its room at the last tick: where the cat leaves from when it goes away
  let exitIds = { left: null, right: null };
  let exitFoot = null; // the foot line the exits were found for (kept while the cat is in the air)
  let lastLeft = { key: null, at: -Infinity }; // the room the cat last left, and when
  let lift = 0; // px the frame under the cat scrolled up since the last tick
  let comeTo = null; // the window that asked for the cat (/cat come)
  let moments = [];
  let houseNews = "";
  let worldKey = ""; // the brain's world and the ids of the rooms past its exits, as placed
  let seq = 0;
  let lastCat = null;
  let catKey = "";
  let statusDue = false;
  let curMode = "adaptive";
  let modeAt = started;
  let lastTick = null;
  let lastSave = started;
  let tickCancel = null;
  let tickAt = Infinity;
  let dead = false;
  let stopped = false;

  function loadInner(t) {
    const loaded = loadPet(file, t).inner;
    const gap = (t - loaded.lastSeen) / 1000;
    return gap > 0 ? { ...elapse(loaded, gap, { asleep: true }), lastSeen: t } : loaded;
  }

  function save(t) {
    if (!brain) return;
    inner = { ...brain.inner, lastSeen: t };
    savePet(file, inner);
    brain = { ...brain, inner };
    lastSave = t;
  }

  const send = (v, msg) => {
    try {
      if (v.sock.writableLength > MAX_QUEUE) v.sock.destroy();
      else v.sock.write(encode(msg));
    } catch {}
  };
  const broadcast = (msg) => {
    for (const v of views) send(v, msg);
  };

  // every window's room, shown or on a hidden workspace (shown: false); the shown ones are where the
  // cat can be, the hidden one holding it keeps it until it is shown again or called away
  function rooms() {
    const owners = new Map();
    for (const v of views) {
      if (!v.id || !v.window) continue;
      const o = owners.get(keyOf(v));
      if (!o || newer(v, o)) owners.set(keyOf(v), v);
    }
    const out = [];
    for (const [key, v] of owners)
      if (v.ledges !== null && validGrid(v.window.grid)) out.push({ ...roomOf({ id: v.id, grid: v.window.grid, ledges: v.ledges ?? [], floor: v.floor, frame: v.window.frame }), key, view: v, shown: v.window.shown });
    return out;
  }
  const latest = (list) => list.reduce((a, r) => (!a || newer(r.view, a.view) ? r : a), null);
  const owns = (v) => home !== null && rooms().find((r) => r.key === home)?.view === v;

  // The brain's world for `room`, with exits where a neighbour is in reach of feet on line footY.
  function worldFor(all, room, footY) {
    const n = neighbors(all, room, footY);
    const v = stacked(all, room);
    const exit = (e) => (e ? { land: e.land - room.top } : null);
    const span = (e) => (e ? { x0: e.x0 - room.x0, x1: e.x1 - room.x0 } : null);
    const world = localWorld(room, { left: exit(n.left), right: exit(n.right), up: span(v.up), down: span(v.down) });
    const grid = room.view.window.grid;
    if (room.view.prompt) world.prompt = { x: grid.x + room.view.prompt.col * grid.cell.w - room.x0 };
    const id = (e) => e?.id ?? null;
    return { world, ids: { left: id(n.left), right: id(n.right), up: id(v.up), down: id(v.down) } };
  }
  function place({ world, ids }) {
    brain = setWorld(brain, world);
    exitIds = ids;
    worldKey = JSON.stringify({ world, ids });
  }

  const walks = (room) => curMode !== "calm" && !room.view.reducedMotion;
  // Whether the focused room `to` has waited long enough for the cat to come through the door:
  // DOOR_MS when it can't walk there, WALK_GRACE_MS when it could (counted from the focus, or
  // from when the cat last walked out of it).
  function waited(t, all, room, to) {
    // on its way somewhere (a visit, through a floor or a top): it gets there on its own
    if (room.shown && (brain?.body.through || behavior === "visit")) return false;
    const since = Math.max(to.view.focusAt, lastLeft.key === to.key ? lastLeft.at : -Infinity);
    return t - since >= (room.shown && walks(room) && reachable(all, room, to) ? WALK_GRACE_MS : DOOR_MS);
  }

  // Whether the cat can walk from one room to the other, hopping from floor to floor.
  function reachable(all, a, b) {
    const seen = new Set([a.id]);
    const queue = [a];
    while (queue.length) {
      const r = queue.shift();
      if (r.id === b.id) return true;
      for (const n of [...Object.values(neighbors(all, r, r.bottom)), ...Object.values(stacked(all, r))])
        if (n && !seen.has(n.id)) {
          seen.add(n.id);
          queue.push(all.find((x) => x.id === n.id));
        }
    }
    return false;
  }

  function leave(t, old, side, to) {
    if (old) {
      lastLeft = { key: old.key, at: t };
      broadcast({ type: "trace", room: old.id, side, at: t, title: to.view.title, name: brain.inner.name ?? null });
    }
    home = to.key;
    exitFoot = null;
    lift = 0; // a scroll of the room it left
    statusDue = true;
  }

  function door(t, all, to, old) {
    leave(t, old, null, to);
    place(worldFor(all, to, to.bottom));
    const side = old ? (old.x0 + old.x1 < to.x0 + to.x1 ? "left" : "right") : null;
    // the dust settles where it was (enter clears it) and the yarn stays behind
    brain = { ...enter(brain, { side }), yarn: null };
  }

  // The body walked out of `room` by `side`: it goes on in the neighbour there, where it is on
  // the desktop, and so does the dust it kicked up. The yarn comes along if it is over there too
  // (the brain keeps a yarn inside its room); else it stays behind.
  function cross(t, all, room, side) {
    const { exited, ...body } = brain.body;
    brain = { ...brain, body };
    const to = all.find((r) => r.id === exitIds[side]);
    if (!to) return room;
    leave(t, room, side, to);
    const moved = (q) => ({ ...q, ...toLocal(to, toDesktop(room, q)) });
    const yarn = brain.yarn && moved(brain.yarn);
    const kept = yarn && yarn.x >= 0 && yarn.x <= to.x1 - to.x0 && yarn.y >= 0 && yarn.y <= to.bottom - to.top ? yarn : null;
    // through the floor it falls in from above; out the top it climbs in from below
    const through = body.through === "down" ? "from-above" : body.through === "up" ? "from-below" : body.through;
    brain = { ...brain, body: { ...moved(body), ...(through ? { through } : {}) }, dust: (brain.dust ?? []).map(moved), yarn: kept };
    place(worldFor(all, to, brain.body.y + to.top));
    return to;
  }

  // The room the cat goes on in when the window it was in is gone (the old keeper's own, closed):
  // the room its middle is over, else the nearest within NEAR_ROOM of it, else null.
  function roomUnder(all, p) {
    const mid = { x: p.x + CAT_W / 2, y: p.y - CAT_H / 2 };
    const away = (r) => Math.hypot(Math.max(r.x0 - mid.x, mid.x - r.x1, 0), Math.max(r.top - mid.y, mid.y - r.bottom, 0));
    let best = null;
    for (const r of all) if (away(r) <= NEAR_ROOM && (!best || away(r) < away(best))) best = r;
    return best;
  }

  function begin(t, every) {
    const all = every.filter((r) => r.shown);
    // its window, even on a hidden workspace: it waits there
    const at = from && every.find((r) => r.id === from.room);
    if (from && !at && t - started < FROM_WAIT_MS) return false;
    const where = from && num(from.x) && num(from.y);
    // its window didn't come back: where it was, if a room is there, else through the door
    const under = !at && where ? roomUnder(all, from) : null;
    const room = at || under || latest(all);
    if (!room) return false;
    const w = worldFor(all, room, room.bottom);
    brain = createBrain({ inner, world: w.world, seed: random() * 2 ** 32, now: t });
    home = room.key;
    lastSave = t;
    if ((at || under) && where) {
      // clamped into the room by place() below
      const p = toLocal(room, from);
      brain = { ...brain, body: { ...brain.body, ...p, facing: from.facing === "left" ? "left" : "right", grounded: true } };
    } else if (where) brain = enter(brain, { side: from.x + CAT_W / 2 < (room.x0 + room.x1) / 2 ? "left" : "right" });
    place(w);
    statusDue = true;
    return true;
  }

  // What the other windows want, for the brain: { waitingElsewhere, focusedElsewhere }, each
  // { id, side } (side null when it can't walk there) or null.
  function houseMoment(all, room) {
    const sideOf = (r) => ["left", "right", "down", "up"].find((side) => exitIds[side] === r.id) ?? null;
    const pick = (list) => {
      const r = list.find(sideOf) ?? list[0];
      return r ? { id: r.id, side: sideOf(r) } : null;
    };
    const f = latest(all);
    return {
      type: "house",
      waitingElsewhere: pick(all.filter((r) => r !== room && r.view.waiting)),
      focusedElsewhere: f && f !== room && f.view.focused ? pick([f]) : null,
    };
  }

  function senses(all, room) {
    const snap = { ...QUIET, ...room.view.snapshot };
    const grid = room.view.window.grid;
    // the cursor arrives as a column of that window and the brain wants room px
    if (num(snap.typing?.cursor)) snap.typing = { ...snap.typing, cursor: grid.x + snap.typing.cursor * grid.cell.w - room.x0 };
    const news = houseMoment(all, room);
    const key = JSON.stringify(news);
    const heard = moments;
    moments = [];
    if (key !== houseNews) {
      houseNews = key;
      heard.push(news);
    }
    return { snapshot: snap, moments: heard, mode: curMode, reducedMotion: room.view.reducedMotion };
  }

  function catMessage(room, id, r) {
    const left = room.x0 + r.x;
    const foot = room.top + r.y;
    return {
      room: id,
      x: left,
      y: foot,
      name: r.name,
      edits: r.edits,
      rise: r.rise,
      pose: r.pose,
      facing: r.facing,
      effects: r.effects.map((e) => ({ glyph: e.glyph, x: left + e.dx, y: foot - CAT_H + e.dy })),
      props: r.props.map((p) => ({ kind: p.kind, ...toDesktop(room, p) })),
      dust: r.dust.map((d) => toDesktop(room, d)),
    };
  }

  const status = () => ({
    type: "status",
    holding: true,
    behavior,
    inner: brain?.inner ?? inner,
    mode: curMode,
    room: lastRoom ? { id: lastRoom.id, title: lastRoom.view.title } : null,
  });

  function scheduleTick(ms) {
    tickCancel?.();
    tickAt = now() + ms;
    tickCancel = schedule(guardedTick, ms);
  }
  // The cat's window isn't shown: its last cat message goes again marked away, once, so windows at
  // the same place on the workspace now shown don't draw it (even while no view is focused and the
  // brain rests).
  function markAway() {
    const r = rooms().find((x) => x.key === home);
    if (!r || r.shown || !lastCat || lastCat.away) return;
    lastCat = { ...lastCat, seq: ++seq, away: true };
    catKey = null;
    broadcast(lastCat);
  }

  function poke() {
    if (!dead && !stopped && tickAt - now() > MOVING_MS) scheduleTick(MOVING_MS);
  }

  function tick() {
    tickCancel = null;
    tickAt = Infinity;
    const t = now();
    if (t - modeAt >= MODE_MS) {
      const m = mode();
      if (m !== curMode) statusDue = true;
      curMode = m;
      modeAt = t;
    }
    if (brain) markAway();
    if (![...views].some((v) => v.focused)) return; // a focus message starts it again
    if (curMode === "off") return scheduleTick(RESTING_MS);
    const every = rooms();
    const all = every.filter((r) => r.shown);
    if (!brain && !begin(t, every)) {
      if (all.length) scheduleTick(RESTING_MS); // waiting for the window the cat was in
      return;
    }
    let room = all.find((r) => r.key === home);
    const looked = latest(all);
    const called = comeTo && all.find((r) => r.key === comeTo);
    comeTo = null;
    // its window is on a hidden workspace: the cat waits there, unless called or looked for elsewhere
    const away = !room && every.find((r) => r.key === home);
    if (away) {
      const to = called || (looked?.view.focused && waited(t, all, away, looked) ? looked : null);
      if (!to) return scheduleTick(RESTING_MS);
      door(t, all, to, away);
      room = to;
    } else if (!room) {
      if (!looked) return; // nowhere to be until a window is shown
      door(t, all, looked, lastRoom);
      room = looked;
    } else if (called && called !== room) {
      door(t, all, called, room);
      room = called;
    } else if (looked !== room && looked.view.focused && waited(t, all, room, looked)) {
      door(t, all, looked, room);
      room = looked;
    }

    // the frame scrolled: a cat standing on a ledge rides it up
    const b = brain.body;
    if (lift && b.grounded && b.y < brain.world.height) brain = { ...brain, body: { ...b, y: b.y - lift } };
    lift = 0;
    exitFoot = brain.body.grounded || exitFoot === null ? brain.body.y + room.top : exitFoot;
    const w = worldFor(all, room, exitFoot);
    // another room past an exit, the same world (another tab in the window below): placed again too
    if (JSON.stringify({ world: w.world, ids: w.ids }) !== worldKey) place(w);

    const dt = lastTick === null ? MOVING_MS / 1000 : (t - lastTick) / 1000;
    lastTick = t;
    const out = step(brain, dt, senses(all, room), random);
    brain = out.state;
    if (out.behavior !== behavior) statusDue = true;
    behavior = out.behavior;
    const shown = brain.body.exited ? cross(t, all, room, brain.body.exited) : room;
    lastRoom = shown;

    // drawn where the step left it; after a crossing the new room draws it
    const msg = catMessage(room, shown.id, out.render);
    const key = JSON.stringify(msg);
    const changed = key !== catKey;
    if (changed) {
      catKey = key;
      lastCat = { type: "cat", seq: ++seq, ...msg };
      broadcast(lastCat);
    }
    if (t - lastSave >= SAVE_MS) save(t);
    if (statusDue) {
      statusDue = false;
      broadcast(status());
    }
    const body = brain.body;
    const moving = body.vx !== 0 || !body.grounded || Boolean(brain.yarn?.vx) || changed;
    scheduleTick(moving ? MOVING_MS : RESTING_MS);
  }

  function pushMoment(m) {
    moments.push(m);
    if (moments.length > MAX_MOMENTS) moments.splice(0, moments.length - MAX_MOMENTS);
  }

  function command(v, name, arg) {
    if (name === "name") {
      const n = sanitizeName(arg);
      if (n && brain) {
        brain = { ...brain, inner: { ...brain.inner, name: n } };
        save(now());
      } else if (n) inner = { ...inner, name: n };
    } else if (name === "come") {
      comeTo = keyOf(v);
      pushMoment({ type: "interact", action: "come" });
    } else if (INTERACT.has(name)) pushMoment({ type: "interact", action: name });
    statusDue = true;
  }

  function hear(v, m) {
    v.heard++;
    switch (m.type) {
      case "hello":
        if (typeof m.id === "string" && m.id) v.id = m.id;
        v.title = sanitizeText(m.title, 40);
        v.renderer = typeof m.renderer === "string" ? m.renderer : null;
        v.reducedMotion = Boolean(m.reducedMotion);
        if (lastCat) send(v, lastCat);
        send(v, status());
        break;
      case "window":
        v.window = { grid: m.grid, frame: frameOf(m.frame), address: typeof m.address === "string" && m.address ? m.address : null, shown: m.shown !== false };
        break;
      case "ledges":
        v.ledges = cleanLedges(m.ledges);
        v.prompt = num(m.prompt?.col) ? { col: m.prompt.col } : null;
        v.floor = pos(m.floor) ? m.floor : null;
        if (pos(m.scrolled) && validGrid(v.window?.grid) && owns(v)) lift += m.scrolled * v.window.grid.cell.h;
        break;
      case "focus": {
        const focused = Boolean(m.focused);
        const t = now();
        if (focused && !v.focused) v.focusAt = t;
        if (focused !== v.focused) v.seenAt = t;
        v.focused = focused;
        break;
      }
      case "waiting":
        v.waiting = Boolean(m.waiting);
        break;
      case "senses":
        v.snapshot = m.snapshot && typeof m.snapshot === "object" ? m.snapshot : null;
        break;
      case "moment":
        if (MOMENTS.has(m.moment?.type) && owns(v)) pushMoment({ ...m.moment });
        break;
      case "pointer": {
        const room = POINTER.has(m.action) && owns(v) ? rooms().find((r) => r.key === home) : null;
        if (!room) break;
        const p = num(m.x) && num(m.y) ? toLocal(room, m) : {};
        pushMoment({ type: "interact", action: m.action, ...p });
        break;
      }
      case "command":
        command(v, m.name, m.arg);
        break;
      default:
        return;
    }
    poke();
  }

  function shut() {
    server.off("connection", onConnection);
    try {
      if (server.listening) server.close();
    } catch {}
    for (const v of views) v.sock.destroy();
    views.clear();
  }

  function fail(error) {
    if (dead) return;
    dead = true;
    tickCancel?.();
    try {
      save(now());
    } catch {}
    try {
      const log = path.join(path.dirname(file), "cat.log");
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.appendFileSync(log, `${new Date().toISOString()} the cat's keeper stopped: ${String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ")}\n`);
    } catch {}
    try {
      const failures = failuresFile(env);
      if (failures) {
        const t = now();
        privateDir(path.dirname(failures));
        const recent = [...recentFailures(failures, t), t];
        fs.writeFileSync(failures, recent.map((at) => `${at}\n`).join(""));
        if (recent.length >= FAILS) fs.writeFileSync(stopFile(env), `${t}\n`);
      }
    } catch {}
    try {
      shut();
    } catch {}
  }
  const guard =
    (fn) =>
    (...args) => {
      if (dead || stopped) return undefined;
      try {
        return fn(...args);
      } catch (e) {
        fail(e);
        return undefined;
      }
    };
  const guardedTick = guard(tick);

  const onConnection = guard((sock) => {
    const v = { sock, id: null, title: null, renderer: null, reducedMotion: false, window: null, ledges: undefined, prompt: null, floor: null, focused: false, focusAt: -Infinity, seenAt: -Infinity, waiting: false, snapshot: null, heard: 0, order: order++ };
    views.add(v);
    sock.on("error", () => {});
    sock.on("data", guard(lines(guard((m) => hear(v, m)))));
    sock.on(
      "close",
      guard(() => {
        views.delete(v);
        poke();
      }),
    );
  });
  server.on("connection", onConnection);
  guard(() => {
    curMode = mode();
    inner = loadInner(started);
  })();

  return {
    stop() {
      if (stopped) return;
      try {
        if (brain && !dead) save(now());
      } catch {}
      stopped = true;
      tickCancel?.();
      try {
        shut();
      } catch {}
    },
    // the views connected, for tests and /cat: { id, title, address, shown, focused, room, heard }
    views() {
      const owners = new Set(rooms().filter((r) => r.shown).map((r) => r.view));
      return [...views]
        .filter((v) => v.id)
        .map((v) => ({ id: v.id, title: v.title, address: v.window?.address ?? null, shown: Boolean(v.window?.shown), focused: v.focused, room: owners.has(v), heard: v.heard }));
    },
  };
}
