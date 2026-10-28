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
import { subscribe as listen, snapshot, drain, feed, setScripted, setNameForSenses } from "./senses.js";
import { createBrain, step as brainStep, setWorld as brainSetWorld, rng } from "./brain.js";
import { loadPet, savePet, petPath, newInner, elapse, sanitizeName } from "./mood.js";
import { houseDir, createHouse, HEARTBEAT_MS } from "./house.js";
import { catMode, readCatMode } from "./settings.js";

const FRAME_MS = 250; // the views redraw for the cat at most this often: each redraw is a whole Ink frame
const MOVING_MS = FRAME_MS; // a tick per frame while it moves; more would only be thrown away
const POKE_MS = 100; // how soon a moment from the senses is answered
const RESTING_MS = 333;
const SAVE_MS = 60_000;
const AWAY_MS = 10 * 60 * 1000;
const DEFAULT_WORLD = { width: 80, height: 4, platforms: [{ x0: 0, x1: 79, y: 3 }], props: [] };
const MOMENTS = new Set(["tool", "turn", "submit", "interact", "returned", "house"]);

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
    return { ...newInner(now), ...raw };
  } catch {
    return newInner(now);
  }
}

// -> runtime, or null when the cat is off or the session isn't interactive. `config` is the
// global config, or a function returning it (read from upstream when left out); the setting is
// read again on every heartbeat, so /config's "Cat" row takes effect within two seconds. `step`
// replaces the brain and `seed` its randomness in tests.
export function startCat({ env = process.env, now = Date.now, schedule = realSchedule, interactive = false, config, step = brainStep, seed } = {}) {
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

  let world = DEFAULT_WORLD;
  let screen = { columns: null, rows: null, renderer: null, reducedMotion: false };
  let brain = null; // only while this session holds the cat
  let behavior = null;
  let render = null;
  let renderKey = "";
  let shownAt = -Infinity; // when the views were last told to redraw
  let focused = true;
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
    brain = createBrain({ inner, world, seed: script ? 1 : random() * 2 ** 32, now: script ? 1 : t });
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
    if (!brain || !focused || hidden || dead || stopped) return;
    if (!tickCancel || tickAt - now() > POKE_MS) scheduleTick(POKE_MS);
  }

  function tick() {
    tickCancel = null;
    tickAt = Infinity;
    const t = now();
    if (!brain || hidden || !focused) {
      if (!brain) drain();
      return; // wake() starts it again
    }
    const dt = lastTick === null ? MOVING_MS / 1000 : (t - lastTick) / 1000;
    lastTick = t;
    const out = step(brain, dt, { snapshot: snapshot(), moments: drain(), mode, reducedMotion: screen.reducedMotion }, random);
    brain = out.state;
    behavior = out.behavior;
    // what the views draw: an effect's remaining time is not a reason to redraw
    const r = out.render;
    const key = JSON.stringify([r.x, r.y, r.pose, r.facing, r.effects.map((e) => [e.glyph, e.dx, e.dy]), r.props]);
    // a change waits for the next tick when the last redraw was under FRAME_MS ago
    if (key !== renderKey && t - shownAt >= FRAME_MS) {
      renderKey = key;
      render = out.render;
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

  const info = () => ({
    columns: screen.columns ?? world.width,
    rows: screen.rows,
    renderer: screen.renderer,
    focused,
    waiting: snapshot().status === "waiting",
    title: path.basename(process.cwd()),
  });

  function beat() {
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
      beatCancel = schedule(guardedBeat, HEARTBEAT_MS);
      return;
    }
    if (house) {
      house.beat(t, info());
      const holds = house.holds(t);
      if (holds && !brain) {
        hold(t);
        wake();
      } else if (!holds && brain) {
        brain = null; // someone took the cat (/cat come in another window)
        render = null;
        renderKey = "";
        tickCancel?.();
        tickCancel = null;
        notify();
      }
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
        if (focused && !event.focused) lastActive = t;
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
      world = w;
      if (brain) brain = brainSetWorld(brain, w);
      wake();
    }),
    // what the view knows about the terminal: { columns, rows, renderer, reducedMotion }
    setScreen: guard((s) => {
      screen = { ...screen, ...s };
    }),
    render: () => (dead || hidden || stopped || !brain ? null : render),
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
        case "come":
          if (house) house.claim(t, { force: true });
          beat();
          feed({ type: "interact", action: "come" });
          return Boolean(brain);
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
        holderTitle = h ? house.sessions(t).find((s) => s.id === h)?.title ?? null : null;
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
      if (script) setScripted(false);
      notify();
    },
  };

  guardedBeat();
  return runtime;
}

// ---------------------------------------------------------------- the views' side

let shared; // undefined: not started yet; null: off

// The session's runtime, started on first use and stopped on exit.
export function getCatRuntime() {
  if (shared === undefined) {
    shared = null;
    try {
      shared = startCat({ interactive: Boolean(process.stdout.isTTY) });
      if (shared) process.once("exit", () => shared?.stop());
    } catch {
      shared = null;
    }
  }
  return shared;
}

// The runtime once the view has drawn its first frame (the cat never delays startup).
export function useCatRuntime() {
  const [rt, setRt] = useState(null);
  useEffect(() => {
    setRt(getCatRuntime());
  }, []);
  return rt;
}

const noSubscribe = () => () => {};
const nothing = () => null;

// What the cat looks like now, or null when this session doesn't show it.
export function useCatRender(rt) {
  return useSyncExternalStore(rt ? rt.subscribe : noSubscribe, rt ? rt.render : nothing);
}
