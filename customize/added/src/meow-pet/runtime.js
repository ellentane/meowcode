// The cat's runtime: the clock the brain ticks on, the house, saving, and the hook the views draw
// from. Created lazily by the first view that mounts (never at import), only in interactive
// sessions with the cat on.
//
// Ticks: 4 a second while the cat moves (one per frame: the views redraw for it at most every
// 250 ms, each redraw being a whole Ink frame), 3 at rest, none while the window is unfocused or
// the cat is elsewhere (then only the 2 s heartbeat runs). A moment from the senses brings the next tick
// forward so reactions don't wait for a resting tick. Only the session holding the cat runs the
// brain and writes pet.json (every 60 s, on exit). Anything that throws hides the cat for the rest
// of the session, writes one line to meowcode/cat.log and never reaches the caller.
//
// MEOWCODE_CAT_SCRIPT=<file> (screen captures): JSON lines { at: ms, event } replace the live
// senses; the cat starts new (seed 1, clock 1), saves nothing and uses no house.

import fs from "node:fs";
import path from "node:path";
import { useEffect, useState, useSyncExternalStore } from "../vendor/react/react.js";
import { defaultHub } from "./senses.js";
import { createBrain, step as brainStep, setWorld as brainSetWorld, enter as brainEnter, rng } from "./brain.js";
import { UX, UY } from "./body.js";
import { loadPet, savePet, petPath, newInner, elapse, sanitizeName, sanitizeText } from "./mood.js";
import { houseDir, createHouse, HEARTBEAT_MS } from "./house.js";
import { hyprAvailable, liveHypr, neighbors, cellSize, toRow } from "./hypr.js";
import { catMode, readCatMode } from "./settings.js";

const FRAME_MS = 250; // the views redraw for the cat at most this often: each redraw is a whole Ink frame
const MOVING_MS = FRAME_MS; // a tick per frame while it moves; more would only be thrown away
const POKE_MS = 100; // how soon a moment from the senses is answered
const RESTING_MS = 333;
const SAVE_MS = 60_000;
const AWAY_MS = 10 * 60 * 1000;
const DEFAULT_WORLD = { width: 80, height: 4, platforms: [{ x0: 0, x1: 79, y: 3 }], props: [] };
const MOMENTS = new Set(["tool", "turn", "submit", "interact", "returned", "house"]);
const DOOR_MS = 3000; // focus held this long brings the cat through the door
const WALK_GRACE_MS = 12_000; // a window the cat could walk to asks through the door after this
const TRACE_MS = 60_000; // paw prints in the window it left
const CALL_MS = 15_000; // /cat come in a neighbor: how long the call pulls
const FLOOR_FROM_BOTTOM = 7; // the floor band's feet row, counted from the terminal's last row

// The brain works in pixels and this runtime's views in cells: a cell is UX px wide and UY px tall,
// a row's feet stand on the line under it and a column's x is its middle.
const footPx = (row) => (row + 1) * UY;
const colPx = (col) => col * UX + UX / 2;
const pxWorld = (w) => ({
  ...w,
  width: w.width * UX,
  height: w.height * UY,
  platforms: (w.platforms ?? []).map((p) => ({ x0: p.x0 * UX, x1: (p.x1 + 1) * UX - 1, y: footPx(p.y) })),
  ...(Number.isFinite(w.prompt?.x) ? { prompt: { ...w.prompt, x: colPx(w.prompt.x) } } : {}),
});
const pxSnapshot = (s) => (Number.isFinite(s.typing?.cursor) ? { ...s, typing: { ...s.typing, cursor: s.typing.cursor * UX } } : s);
const pxMoment = (m) =>
  m?.type === "interact" && Number.isFinite(m.x) ? { ...m, x: colPx(m.x), ...(Number.isFinite(m.y) ? { y: footPx(m.y) } : {}) } : m;
const cellRender = (r) => ({
  ...r,
  x: Math.round(r.x / UX),
  y: Math.round(r.y / UY) - 1,
  effects: r.effects.map((e) => ({ ...e, dx: Math.floor(e.dx / UX), dy: Math.round(e.dy / UY) })),
  props: r.props.map((p) => ({ ...p, x: Math.round(p.x / UX), y: Math.round(p.y / UY) - 1 })),
});

function realSchedule(fn, ms) {
  const h = setTimeout(fn, ms);
  h.unref?.();
  return () => clearTimeout(h);
}

function readScript(file) {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((l) => Number.isFinite(l?.at) && l.event && typeof l.event === "object")
    .sort((a, b) => a.at - b.at);
}

// A pet.json read for /cat in a window that doesn't hold the cat: never moves a broken file.
function peekPet(file, now) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return { ...newInner(now), ...raw, name: sanitizeName(raw?.name) };
  } catch {
    return newInner(now);
  }
}

// -> runtime, or null when the cat is off or the session isn't interactive. `config` is the
// global config, or a function returning it (read from upstream when left out); the setting is
// read again on every heartbeat, so /config's "Cat" row takes effect within two seconds. `step`
// replaces the brain and `seed` its randomness in tests.
// `hub` is the sense hub (tests give each session its own); `hypr` the window geometry
// ({ window() -> client, clients() -> clients }, null for none; Hyprland's when left out).
export function startCat({ env = process.env, now = Date.now, schedule = realSchedule, interactive = false, config, step = brainStep, seed, hub = defaultHub, hypr } = {}) {
  const { subscribe: listen, snapshot, drain, feed, setScripted, setNameForSenses } = hub;
  const readMode = () => (config === undefined ? readCatMode(env) : catMode(env, typeof config === "function" ? config() : config));
  let mode = readMode();
  if (mode === "off" || !interactive) return null;

  const script = env.MEOWCODE_CAT_SCRIPT ? readScript(env.MEOWCODE_CAT_SCRIPT) : null;
  const id = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const file = petPath(env);
  const started = now();
  let house = null;
  if (!script) {
    const dir = houseDir(env);
    if (dir)
      try {
        house = createHouse({ dir, id, now: started });
      } catch {}
  }

  let baseWorld = DEFAULT_WORLD; // the view's
  let exits = { left: false, right: false };
  let world = DEFAULT_WORLD; // the view's, with exits where a neighbor window has a session
  let trace = null; // { side, at, title, name } after the cat left this window
  let focusSince = started; // focused since when (null: not focused)
  let focusKnown = false; // the terminal reports focus (else `focused` is only upstream's guess)
  let wantedAt = -Infinity; // when this session last asked for the cat
  let lostAt = -Infinity; // when the cat last left this session
  let unwatch = null; // the house folder watch
  let calledAt = null; // /cat come in a window the holder can walk to
  let houseNews = ""; // the last house moment told to the brain
  let othersFocused = false;
  let screen = { columns: null, rows: null, renderer: null, reducedMotion: false };
  let brain = null; // only while this session holds the cat
  let behavior = null;
  let render = null;
  let renderKey = "";
  let shownAt = -Infinity; // when the views were last told to redraw
  let focused = true;
  if (hypr === undefined) hypr = !script && hyprAvailable(env) && process.stdout.isTTY ? liveHypr({ env, write: (s) => process.stdout.write(s) }) : null;
  let hidden = false;
  let dead = false;
  let stopped = false;
  let away = false;
  let lastTick = null;
  let lastSave = started;
  let lastActive = started; // last input, or when focus was lost
  let broken = false;
  let tickCancel = null;
  let tickAt = Infinity;
  let beatCancel = null;
  const timers = new Set();
  const subs = new Set();
  const random = rng(script ? 1 : seed ?? (started ^ process.pid) >>> 0);

  const notify = () => {
    for (const fn of subs)
      try {
        fn();
      } catch {}
  };

  function fail(error) {
    if (dead) return;
    dead = true;
    render = null;
    tickCancel?.();
    beatCancel?.();
    try {
      hypr?.stop?.();
      unwatch?.();
    } catch {}
    for (const c of timers) c();
    try {
      unlisten();
    } catch {}
    try {
      const log = path.join(path.dirname(file), "cat.log");
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.appendFileSync(log, `${new Date().toISOString()} the cat stopped: ${String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ")}\n`);
    } catch {}
    notify();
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

  function loadInner(t) {
    if (script) return newInner(1);
    const loaded = loadPet(file, t);
    if (loaded.broken) broken = true;
    const gap = (t - loaded.inner.lastSeen) / 1000;
    return gap > 0 ? { ...elapse(loaded.inner, gap, { asleep: true }), lastSeen: t } : loaded.inner;
  }

  function save(t) {
    if (!brain || script) return;
    const inner = { ...brain.inner, lastSeen: t };
    savePet(file, inner);
    brain = { ...brain, inner };
    lastSave = t;
  }

  function hold(t) {
    const inner = loadInner(t);
    setNameForSenses(inner.name);
    brain = createBrain({ inner, world: pxWorld(world), seed: script ? 1 : random() * 2 ** 32, now: script ? 1 : t });
    lastTick = t;
    lastSave = t;
  }

  function scheduleTick(ms) {
    tickCancel?.();
    tickAt = now() + ms;
    tickCancel = schedule(guardedTick, ms);
  }
  // brings the next tick forward (a moment came in) or starts ticking again
  function wake() {
    if (!brain || !(focused || othersFocused) || hidden || dead || stopped) return;
    if (!tickCancel || tickAt - now() > POKE_MS) scheduleTick(POKE_MS);
  }

  function tick() {
    tickCancel = null;
    tickAt = Infinity;
    const t = now();
    if (!brain || hidden || !(focused || othersFocused)) {
      if (!brain) drain();
      return; // wake() starts it again
    }
    const dt = lastTick === null ? MOVING_MS / 1000 : (t - lastTick) / 1000;
    lastTick = t;
    const out = step(brain, dt, { snapshot: pxSnapshot(snapshot()), moments: drain().map(pxMoment), mode, reducedMotion: screen.reducedMotion }, random);
    brain = out.state;
    behavior = out.behavior;
    if (brain.body.exited) {
      crossOver(t, brain.body.exited);
      return;
    }
    // what the views draw: an effect's remaining time is not a reason to redraw
    const r = cellRender(out.render);
    const key = JSON.stringify([r.x, r.y, r.pose, r.facing, r.effects.map((e) => [e.glyph, e.dx, e.dy]), r.props]);
    // a change waits for the next tick when the last redraw was under FRAME_MS ago
    if (key !== renderKey && t - shownAt >= FRAME_MS) {
      renderKey = key;
      render = r;
      shownAt = t;
      notify();
    }
    if (t - lastSave >= SAVE_MS) save(t);
    const b = brain.body;
    // a fading effect is fine at the resting rate; a change held back by the frame cap is not
    const moving = b.vx !== 0 || !b.grounded || Boolean(brain.yarn?.vx) || key !== renderKey;
    scheduleTick(moving ? MOVING_MS : RESTING_MS);
  }
  const guardedTick = guard(tick);

  const me = () => {
    try {
      return hypr?.window() ?? null;
    } catch {
      return null;
    }
  };
  const clients = () => {
    try {
      return hypr?.clients() ?? [];
    } catch {
      return [];
    }
  };
  const cells = () => cellSize(me(), { columns: screen.columns, rows: screen.rows });
  // where the cat's feet are on the screen, in pixels
  function catPx() {
    const w = me(), c = cells();
    if (!w || !c) return null;
    const row = screen.renderer === "fullscreen" && render ? render.y : (screen.rows ?? 24) - FLOOR_FROM_BOTTOM;
    return w.at[1] + (row + 0.5) * c.h;
  }
  const info = () => {
    const w = me();
    return {
      columns: screen.columns ?? world.width,
      rows: screen.rows,
      renderer: screen.renderer,
      focused,
      waiting: snapshot().status === "waiting" || (calledAt !== null && now() - calledAt < CALL_MS),
      title: path.basename(process.cwd()),
      window: w ? { address: w.address, at: w.at, size: w.size, workspace: w.workspace ? { id: w.workspace.id } : null } : null,
      cellPx: cells(),
    };
  };

  // The other live sessions by side: whose windows touch mine at the cat's height. Several
  // sessions in tabs of one window: the most recently focused counts.
  function sides(t, others) {
    const out = { left: null, right: null };
    const w = me(), c = cells(), y = catPx();
    if (!w || !c || y === null) return out;
    const n = neighbors(clients(), w, { cellPx: c, at: { y_px: y } });
    for (const side of ["left", "right"]) {
      const addr = n[side]?.address;
      if (!addr) continue;
      const there = others.filter((o) => o.window?.address === addr).sort((p, q) => (q.lastFocusAt ?? 0) - (p.lastFocusAt ?? 0));
      out[side] = there[0] ?? null;
    }
    return out;
  }
  const sideOf = (s, by) => (by.left?.id === s.id ? "left" : by.right?.id === s.id ? "right" : null);

  function setExits(next) {
    if (next.left === exits.left && next.right === exits.right) return;
    exits = next;
    world = { ...baseWorld, exits };
    if (brain) brain = brainSetWorld(brain, pxWorld(world));
  }

  // The holder's view of the house: exits where a session's window touches, and what pulls the cat.
  function senseHouse(t) {
    const others = house.sessions(t).filter((o) => o.id !== id);
    othersFocused = others.some((o) => o.focused);
    const by = sides(t, others);
    setExits({ left: Boolean(by.left), right: Boolean(by.right) });
    const pick = (list) => {
      const withSide = list.find((o) => sideOf(o, by));
      const o = withSide ?? list[0];
      return o ? { id: o.id, side: sideOf(o, by) } : null;
    };
    const news = {
      type: "house",
      waitingElsewhere: pick(others.filter((o) => o.waiting)),
      focusedElsewhere: focused ? null : pick(others.filter((o) => o.focused).sort((p, q) => (q.lastFocusAt ?? 0) - (p.lastFocusAt ?? 0))),
    };
    const key = JSON.stringify(news);
    if (key !== houseNews) {
      houseNews = key;
      feed(news);
    }
  }

  // The cat walked off this window's `side` edge: hand it to the session there.
  function crossOver(t, side) {
    const others = house ? house.sessions(t).filter((o) => o.id !== id) : [];
    const to = sides(t, others)[side];
    if (!to) {
      brain = brainSetWorld(brain, pxWorld({ ...world, exits: { left: false, right: false } }));
      scheduleTick(MOVING_MS);
      return;
    }
    save(t); // the receiver loads the cat from pet.json
    house.handoff(t, { to: to.id, side, y_px: catPx(), vx: brain.body.vx, behavior });
    leaveTrace(t, side, sanitizeText(to.title, 40));
  }

  function leaveTrace(t, side, title) {
    lostAt = t;
    trace = { side, at: t, title: title ?? null, name: brain?.inner?.name ?? null };
    brain = null;
    render = null;
    renderKey = "";
    tickCancel?.();
    tickCancel = null;
    // the prints fade one at a time (floor-view.js); the views redraw for each
    for (let at = TRACE_MS / 6; at <= TRACE_MS + 10; at += TRACE_MS / 6) {
      const cancel = schedule(guard(() => {
        timers.delete(cancel);
        notify();
      }), Math.min(at + 10, TRACE_MS + 10));
      timers.add(cancel);
    }
    notify();
  }

  // This session just got the cat: it comes in by the handoff's side, or through the door.
  function arrive(t, h, before) {
    let side = h?.side ?? null;
    let y = null;
    const w = me(), c = cells();
    if (h?.y_px != null && w && c && screen.renderer === "fullscreen") y = toRow(h.y_px, w, c);
    if (!side) {
      // through the door: from the side nearest where it was
      const old = before?.window, mine = w;
      if (old?.at && mine?.at) side = old.at[0] + old.size[0] / 2 < mine.at[0] + mine.size[0] / 2 ? "left" : "right";
    }
    brain = brainEnter(brain, { side, y: y === null ? null : footPx(y) });
  }

  function beat() {
    beatCancel?.(); // called directly too (/cat come): never two heartbeat loops
    beatCancel = null;
    const t = now();
    const was = mode;
    mode = readMode();
    if (mode === "off") {
      // switched off in /config: nothing of the cat runs but this check
      if (was !== "off") {
        if (brain) save(t);
        brain = null;
        render = null;
        renderKey = "";
        tickCancel?.();
        tickCancel = null;
        house?.leave(t);
        notify();
      }
      // off in /config: no geometry either (comes back with a restart or the next start)
      hypr?.stop?.();
      hypr = null;
      beatCancel = schedule(guardedBeat, HEARTBEAT_MS);
      return;
    }
    if (house) {
      const before = house.sessions(t).find((o) => o.id === house.holder(t)) ?? null;
      house.beat(t, info());
      const holds = house.holds(t);
      if (!holds && focused && focusKnown && focusSince !== null && t - focusSince >= DOOR_MS && t - wantedAt >= DOOR_MS) {
        // looked at for a while: ask for the cat through the door, unless it can walk here (then
        // only if it hasn't come after a while: calm, hidden, or the holder can't see this window)
        // a window waiting for you keeps it
        const holder = house.sessions(t).find((o) => o.id === house.holder(t));
        const walkable = holder && Object.values(sides(t, [holder])).some(Boolean);
        const since = Math.max(focusSince, lostAt, calledAt ?? -Infinity);
        if (holder && !holder.waiting && (!walkable || t - since >= WALK_GRACE_MS)) {
          wantedAt = t;
          house.want(t);
        }
      }
      if (holds && brain) {
        // another window asked for the cat: unless this one is where you are looking, save and hand it over
        const w = house.wanted(t);
        const mineNow = focused && focusKnown && focusSince !== null && focusSince > (w?.at ?? Infinity);
        if (w && !mineNow && !info().waiting) {
          save(t);
          const to = house.sessions(t).find((o) => o.id === w.id);
          house.handoff(t, { to: w.id, side: null, y_px: catPx(), vx: 0, behavior });
          leaveTrace(t, null, sanitizeText(to?.title, 40));
        }
      }
      if (holds && !brain && house.holds(t)) {
        const h = house.takeHandoff(t);
        const from = h?.from ? house.sessions(t).find((o) => o.id === h.from) : before && before.id !== id ? before : null;
        hold(t);
        arrive(t, h, from);
        trace = null;
        calledAt = null;
        wake();
      } else if (!holds && brain) {
        // someone took the cat (through the door, or /cat come in another window)
        leaveTrace(t, null, sanitizeText(house.sessions(t).find((o) => o.id === house.holder(t))?.title, 40));
      }
      if (brain) {
        senseHouse(t);
        wake(); // a window you look at elsewhere keeps it going here
      } else othersFocused = false;
    } else if (!brain) {
      hold(t);
      wake();
    }
    if (!away && !focused && t - lastActive >= AWAY_MS) {
      away = true;
      feed({ type: "away", away: true });
    }
    beatCancel = schedule(guardedBeat, HEARTBEAT_MS);
  }
  const guardedBeat = guard(beat);

  const unlisten = listen(
    guard((event) => {
      const t = now();
      if (event.type === "typing" || event.type === "submit") lastActive = t;
      if (event.type === "focus") {
        focusKnown = event.known !== false;
        if (focused && !event.focused) lastActive = t;
        if (!focused && event.focused) focusSince = t;
        if (!event.focused) focusSince = null;
        focused = Boolean(event.focused);
      }
      if (away && (event.type === "typing" || event.type === "submit" || (event.type === "focus" && event.focused))) {
        away = false;
        feed({ type: "away", away: false });
        feed({ type: "returned" });
      }
      if (MOMENTS.has(event.type) || event.type === "focus" || event.type === "status") wake();
    }),
  );

  if (script) {
    setScripted(true);
    for (const line of script) {
      const cancel = schedule(
        guard(() => {
          timers.delete(cancel);
          feed(line.event);
        }),
        Math.max(0, line.at),
      );
      timers.add(cancel);
    }
  }

  const runtime = {
    setWorld: guard((w) => {
      baseWorld = w;
      world = { ...w, exits };
      if (brain) brain = brainSetWorld(brain, pxWorld(world));
      wake();
    }),
    // what the view knows about the terminal: { columns, rows, renderer, reducedMotion }
    setScreen: guard((s) => {
      screen = { ...screen, ...s };
    }),
    render: () => (dead || hidden || stopped || !brain ? null : render),
    // paw prints in the window the cat left: { side, at, title, name } for a minute, else null
    traces: () => {
      if (trace && now() - trace.at >= TRACE_MS) trace = null;
      return dead || hidden || stopped || brain ? null : trace;
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    // /cat. True when this session acted on it; false when the cat is elsewhere or the input was refused.
    interact: guard((action, args = {}) => {
      const t = now();
      switch (action) {
        case "off":
          hidden = true;
          notify();
          return true;
        case "on":
          hidden = false;
          notify();
          wake();
          return true;
        case "come": {
          if (brain) return true;
          // a holder that can walk here is called over; any other comes through the door
          const holder = house?.sessions(t).find((o) => o.id === house.holder(t));
          if (holder && Object.values(sides(t, [holder])).some(Boolean)) {
            calledAt = t;
            house.beat(t, info());
            return true;
          }
          if (!house) return Boolean(brain);
          wantedAt = t;
          house.want(t);
          beat();
          return true;
        }
        case "name": {
          const name = sanitizeName(args.name);
          if (!name || !brain) return false;
          brain = { ...brain, inner: { ...brain.inner, name } };
          setNameForSenses(name);
          save(t);
          return true;
        }
        default:
          if (!brain) return false;
          feed({ type: "interact", action, ...args });
          return true;
      }
    }),
    status() {
      const t = now();
      let holderTitle = null;
      try {
        const h = house?.holder(t);
        holderTitle = h ? sanitizeText(house.sessions(t).find((s) => s.id === h)?.title, 40) : null;
      } catch {}
      const wasBroken = broken;
      broken = false;
      return { holding: Boolean(brain) && !dead, behavior, inner: brain?.inner ?? peekPet(file, t), mode, hidden, dead, holderTitle, broken: wasBroken };
    },
    stop() {
      if (stopped) return;
      try {
        if (brain && !dead) save(now());
      } catch {}
      stopped = true;
      tickCancel?.();
      beatCancel?.();
      for (const c of timers) c();
      try {
        unlisten();
      } catch {}
      try {
        house?.leave(now());
      } catch {}
      try {
        hypr?.stop?.();
      } catch {}
      try {
        unwatch?.();
      } catch {}
      if (script) setScripted(false);
      notify();
    },
  };

  // a handoff or a claim shows up at once, not at the next beat
  if (house && schedule === realSchedule) {
    try {
      let soon = null;
      const w = fs.watch(houseDir(env), (_, name) => {
        if (name !== "cat.json" || soon) return;
        soon = schedule(() => {
          soon = null;
          beatCancel?.();
          guardedBeat();
        }, 30);
      });
      w.unref?.();
      unwatch = () => w.close();
    } catch {}
  }

  guardedBeat();
  return runtime;
}

// ---------------------------------------------------------------- the views' side

const RETRY_MS = 2000;

// Holds the session's runtime: started on first use; while the cat is off in /config, asked again
// at most every two seconds, so turning it on takes effect without a restart. `never`: off for
// the whole run (MEOWCODE_CAT=off, not a terminal), never asked again.
export function runtimeSlot(start, now = Date.now, { never = false } = {}) {
  let rt = null;
  let askedAt = -Infinity;
  return {
    get() {
      if (rt) return rt;
      if (never && askedAt > -Infinity) return null;
      if (now() - askedAt < RETRY_MS) return null;
      askedAt = now();
      try {
        rt = start() ?? null;
      } catch {
        rt = null;
      }
      return rt;
    },
  };
}

const slot = runtimeSlot(
  () => {
    const rt = startCat({ interactive: Boolean(process.stdout.isTTY) });
    if (rt) process.once("exit", () => rt.stop());
    return rt;
  },
  Date.now,
  { never: process.env.MEOWCODE_CAT === "off" || !process.stdout.isTTY },
);

// The session's runtime, or null while the cat is off.
export function getCatRuntime() {
  return slot.get();
}

// The runtime once the view has drawn its first frame (the cat never delays startup).
// enabled: false (a screen reader) never starts it. While it is off in /config, the view asks again
// every few seconds, so the /config row takes effect without a restart.
export function useCatRuntime(enabled = true) {
  const [rt, setRt] = useState(null);
  useEffect(() => {
    if (!enabled || rt) return undefined;
    const ask = () => {
      const got = getCatRuntime();
      if (got) setRt(got);
      return got;
    };
    if (ask()) return undefined;
    const h = setInterval(() => {
      if (ask()) clearInterval(h);
    }, 5000);
    h.unref?.();
    return () => clearInterval(h);
  }, [enabled, rt]);
  return enabled ? rt : null;
}

const noSubscribe = () => () => {};
const nothing = () => null;

// The paw prints after the cat left this window, or null.
export function useCatTraces(rt) {
  return useSyncExternalStore(rt ? rt.subscribe : noSubscribe, rt ? rt.traces : nothing);
}

// What the cat looks like now, or null when this session doesn't show it.
export function useCatRender(rt) {
  return useSyncExternalStore(rt ? rt.subscribe : noSubscribe, rt ? rt.render : nothing);
}
