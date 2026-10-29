// The session's side of the cat: a view of the one cat every Meowcode window shares. It links to
// the keeper over the socket (view-link.js; the first session to bind runs the keeper in-process),
// tells it about this window and what the session senses, and keeps what the keeper sends that
// concerns this window, for the views to draw. Created lazily by the first view that mounts (never
// at import), only in interactive sessions with the cat on.
//
// What it tells the keeper: who it is (hello), where its window is on the desktop (window: from
// Hyprland when there is one, else a place far from every other window, so the cat comes and goes
// only through the door), the window's ledges, focus, whether the session waits for you, the sense
// hub's snapshot and each moment it drained, the pointer in desktop pixels, and /cat's commands.
//
// The setting is read every two seconds: off in /config closes the link, on opens it again. A
// session that may not keep the shared cat (three keeper failures in the last minute, no
// $XDG_RUNTIME_DIR, no socket) keeps a cat of its own on a private socket. Anything that throws
// hides the cat for the rest of the session, writes one line to meowcode/cat.log and never reaches
// the caller; its link closes, so another session takes over the keeper if it ran here.
//
// MEOWCODE_CAT_SCRIPT=<file> (screen captures): JSON lines { at: ms, event } replace the live
// senses; the cat runs on a private keeper, starts new (seed 1) and saves nothing.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { useEffect, useState, useSyncExternalStore } from "../vendor/react/react.js";
import { defaultHub } from "./senses.js";
import { CAT_H } from "./body.js";
import { newInner, petPath, sanitizeName } from "./mood.js";
import { connectCat } from "./view-link.js";
import { startKeeper as realStartKeeper, keeperAllowed } from "./keeper.js";
import { socketPath } from "./wire.js";
import { gridOf } from "./world.js";
import { hyprAvailable, liveHypr, cellSize } from "./hypr.js";
import { catMode, readCatMode } from "./settings.js";

const BEAT_MS = 2000; // how often the setting is read again
const AWAY_MS = 10 * 60 * 1000;
const TRACE_MS = 60_000; // paw prints in the window it left
const PRINTS = 6; // they fade one at a time (floor-view.js); the views redraw for each
const DEFAULT_CELL = { w: 10, h: 20 }; // until the view knows the terminal's cell
const FAR = 100_000; // px between windows placed without Hyprland
const POINTER = new Set(["pet", "hold", "drop", "bat", "spot"]);
const COMMANDS = new Set(["play", "treat", "nap", "wake"]);

const num = (v) => typeof v === "number" && Number.isFinite(v);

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

// pet.json for /cat before the keeper's status arrives: never moves a broken file.
function peekPet(file, now) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return { ...newInner(now), ...raw, name: sanitizeName(raw?.name) };
  } catch {
    return newInner(now);
  }
}

// Where a window without Hyprland sits: x a large multiple of a hash of its id, so no two such
// windows are ever neighbours.
function farX(id) {
  let h = 0;
  for (const ch of id) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
  return (1 + (h % 1_000_000)) * FAR;
}

// -> runtime, or null when the cat is off or the session isn't interactive. `config` is the
// global config, or a function returning it (read from upstream when left out). `hub` is the
// sense hub (tests give each session its own); `hypr` the window geometry ({ window(), monitors() },
// null for none; Hyprland's when left out); `socket` the shared socket's name (wire.js's by
// default). `step` replaces the brain and `seed` its randomness in a keeper this session runs.
export function startCat({ env = process.env, now = Date.now, schedule = realSchedule, interactive = false, config, step, seed, hub = defaultHub, hypr, socket } = {}) {
  const { subscribe: listen, snapshot, drain, feed, setScripted, setNameForSenses } = hub;
  const readMode = () => (config === undefined ? readCatMode(env) : catMode(env, typeof config === "function" ? config() : config));
  let mode = readMode();
  if (mode === "off" || !interactive) return null;

  const script = env.MEOWCODE_CAT_SCRIPT ? readScript(env.MEOWCODE_CAT_SCRIPT) : null;
  const shared = socket ?? socketPath(env);
  const id = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const title = path.basename(process.cwd());
  let link = null;
  let ownDir = null; // a private keeper's runtime dir (and config dir in script mode)
  let screen = { columns: null, rows: null, renderer: null, reducedMotion: false, cell: null };
  let win = null; // the window message last sent
  let ledges = null; // { ledges, keepOut, prompt? } from the view
  let band = 0; // transitional: rows above the old views' cell world (see setWorld)
  let cat = null; // the last cat message
  let trace = null; // the last trace for this window
  let lastStatus = null;
  let focused = true;
  let away = false;
  let lastActive = now();
  let hidden = false;
  let dead = false;
  let stopped = false;
  let beatCancel = null;
  const timers = new Set(); // the script's lines
  const fades = new Set(); // the paw prints' redraws
  const subs = new Set();
  if (hypr === undefined)
    hypr = !script && hyprAvailable(env) && process.stdout.isTTY ? liveHypr({ env, write: (s) => process.stdout.write(s), onChange: () => guardedWindow() }) : null;

  const notify = () => {
    for (const fn of subs)
      try {
        fn();
      } catch {}
  };

  function teardown() {
    beatCancel?.();
    for (const c of [...timers, ...fades]) c();
    timers.clear();
    fades.clear();
    for (const quiet of [() => unlisten(), () => closeLink(), () => hypr?.stop?.(), () => script && setScripted(false)])
      try {
        quiet();
      } catch {}
    if (ownDir)
      try {
        fs.rmSync(ownDir, { recursive: true, force: true });
      } catch {}
    ownDir = null;
  }

  function fail(error) {
    if (dead) return;
    dead = true;
    try {
      const log = path.join(path.dirname(petPath(env)), "cat.log");
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.appendFileSync(log, `${new Date().toISOString()} the cat stopped: ${String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ")}\n`);
    } catch {}
    teardown();
    notify();
  }
  // fn, returning `otherwise` once the cat is gone or when fn throws
  const guard =
    (fn, otherwise) =>
    (...args) => {
      if (dead || stopped) return otherwise;
      try {
        return fn(...args);
      } catch (e) {
        fail(e);
        return otherwise;
      }
    };

  const here = () => (cat?.room ?? lastStatus?.room?.id) === id;
  const mine = () => (dead || hidden || stopped || !cat || cat.room !== id ? null : cat);

  // ---------------------------------------------------------------- what the keeper hears

  const me = () => {
    try {
      return hypr?.window() ?? null;
    } catch {
      return null;
    }
  };
  const monitors = () => {
    try {
      return hypr?.monitors?.() ?? [];
    } catch {
      return [];
    }
  };

  // The window message: the client's rectangle on the desktop, its grid in desktop px, and
  // whether its workspace is shown on a monitor. Null until the view says the terminal's size.
  function windowNow() {
    const { columns, rows } = screen;
    if (!(columns > 0 && rows > 0)) return null;
    const client = me();
    if (client?.at && client?.size) {
      const all = monitors();
      const scale = all.find((m) => m.id === client.monitor)?.scale;
      const s = num(scale) && scale > 0 ? scale : 1;
      const c = cellSize(client, { columns, rows });
      const cell = screen.cell ?? (c && { w: c.w * s, h: c.h * s });
      const shown = client.mapped !== false && !client.hidden && (!all.length || all.some((m) => m.activeWorkspace?.id === client.workspace?.id));
      const rect = { at: client.at, size: client.size };
      return { rect, grid: gridOf(rect, s, { columns, rows, cell }), address: client.address, workspace: client.workspace?.id ?? null, shown };
    }
    const cell = screen.cell ?? DEFAULT_CELL;
    const rect = { at: [farX(id), 0], size: [columns * cell.w, rows * cell.h] };
    return { rect, grid: gridOf(rect, 1, { columns, rows, cell }), address: id, workspace: null, shown: true };
  }
  function sendWindow() {
    win = windowNow();
    if (win) link?.send("window", win);
  }
  const guardedWindow = guard(sendWindow);

  const sendHello = () =>
    link?.send("hello", { id, title, renderer: screen.renderer, cell: screen.cell ?? win?.grid.cell ?? null, reducedMotion: Boolean(screen.reducedMotion) });
  function sendLedges() {
    if (hidden) link?.send("ledges", { ledges: null, keepOut: [] });
    else if (ledges) link?.send("ledges", ledges);
  }

  // what the sense hub knows now, and the moments it gathered since the last time
  function forward() {
    const moments = drain();
    if (!link) return;
    const snap = snapshot();
    link.send("focus", { focused });
    link.send("waiting", { waiting: snap.status === "waiting" });
    link.send("senses", { snapshot: snap });
    for (const moment of moments) link.send("moment", { moment });
  }

  // ---------------------------------------------------------------- the link

  function openLink() {
    const may = shared && !script && keeperAllowed(env, now);
    let keeperEnv = env;
    let where = shared;
    if (!may) {
      ownDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-cat-"));
      keeperEnv = { ...env, XDG_RUNTIME_DIR: ownDir, ...(script ? { CLAUDE_CONFIG_DIR: ownDir } : {}) };
      where = process.platform === "linux" ? `\0meowcode-cat-own-${id}` : path.join(ownDir, "cat.sock");
    }
    const startKeeper = (o) =>
      keeperAllowed(o.env, now) ? realStartKeeper({ ...o, mode: readMode, ...(step ? { step } : {}), ...(script ? { seed: 1 } : seed !== undefined ? { seed } : {}) }) : null;
    link = connectCat({ env: keeperEnv, id, path: where, startKeeper, now, schedule });
    link.on(
      "cat",
      guard((m) => {
        const was = mine();
        cat = m;
        if (was || mine()) notify();
      }),
    );
    link.on("trace", guard(heardTrace));
    link.on(
      "status",
      guard((m) => {
        lastStatus = m;
        if (m.inner && "name" in m.inner) setNameForSenses(m.inner.name);
      }),
    );
    win = windowNow();
    sendHello();
    if (win) link.send("window", win);
    sendLedges();
    forward();
  }

  function closeLink() {
    if (!link) return;
    link.stop();
    link = null;
    cat = null;
    trace = null;
    notify();
  }

  function heardTrace(m) {
    if (m.room !== id) return;
    trace = m;
    for (const c of fades) c();
    fades.clear();
    for (let i = 1; i <= PRINTS; i++) {
      const cancel = schedule(
        guard(() => {
          fades.delete(cancel);
          notify();
        }),
        (TRACE_MS / PRINTS) * i + 10,
      );
      fades.add(cancel);
    }
    notify();
  }

  // ---------------------------------------------------------------- the session

  function beat() {
    const t = now();
    mode = readMode();
    if (mode === "off") closeLink();
    else if (!link) openLink();
    if (!away && !focused && t - lastActive >= AWAY_MS) {
      away = true;
      feed({ type: "away", away: true });
    }
    beatCancel = schedule(guardedBeat, BEAT_MS);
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
      forward();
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

  // Transitional, until the pixel views replace the cell ones (Tasks 8-9): the old views' cell
  // world and cell render. A cell platform's y is the row the feet are on; the floor band's world
  // is the bottom rows of the window.
  let cells = null;
  let cellsKey = "";
  function cellRender() {
    const r = mine();
    const g = win?.grid;
    if (!r || !g) return (cells = null);
    const col = (x) => Math.round((x - g.x) / g.cell.w);
    const row = (y) => Math.round((y - g.y) / g.cell.h) - 1 - band;
    const next = {
      x: col(r.x),
      y: row(r.y),
      pose: r.pose,
      facing: r.facing,
      effects: r.effects.map((e) => ({ glyph: e.glyph, dx: Math.floor((e.x - r.x) / g.cell.w), dy: Math.round((e.y - (r.y - CAT_H)) / g.cell.h) })),
      props: r.props.map((p) => ({ kind: p.kind, x: col(p.x), y: row(p.y) })),
    };
    const key = JSON.stringify(next);
    if (key !== cellsKey || !cells) {
      cellsKey = key;
      cells = next;
    }
    return cells;
  }
  // a cell { x, y } of the old views on the desktop: the cell's middle, the feet on the line under it
  function cellToPx(a) {
    const g = win?.grid;
    if (!g || !num(a?.x) || !num(a?.y)) return {};
    return { x: g.x + (a.x + 0.5) * g.cell.w, y: g.y + (a.y + band + 1) * g.cell.h };
  }

  function setLedges({ ledges: list, keepOut = [], scrolled, prompt }) {
    ledges = { ledges: list, keepOut, ...(prompt ? { prompt } : {}) };
    // a scroll happens once: the ledges go again without it, so a reconnect doesn't repeat it
    if (!hidden && num(scrolled) && scrolled > 0) link?.send("ledges", { ...ledges, scrolled });
    sendLedges();
  }

  const runtime = {
    // what the view knows about the terminal: { columns, rows, renderer, reducedMotion, cell }
    setScreen: guard((s) => {
      screen = { ...screen, ...s };
      sendWindow();
      sendHello();
    }),
    // the window's ledges [{ c0, c1, row }] and rows kept out; scrolled: rows the frame moved up
    setLedges: guard(setLedges),
    // Transitional (Tasks 8-9 remove it): the old views' cell world as ledges.
    setWorld: guard((w) => {
      const rows = screen.rows ?? w.height;
      band = w.screen ? 0 : Math.max(0, rows - w.height);
      const list = [];
      for (const p of w.platforms ?? []) if (band + p.y + 1 < rows) list.push({ c0: p.x0, c1: p.x1, row: band + p.y + 1 });
      setLedges({ ledges: list, keepOut: [], prompt: num(w.prompt?.x) ? { col: w.prompt.x } : undefined });
    }),
    // the keeper's cat message (desktop px) while the cat is in this window, else null
    render: () => mine(),
    cellRender: guard(cellRender, null),
    // paw prints in the window the cat left: { room, side, at, title, name } for a minute, else null
    traces: () => {
      if (trace && (now() - trace.at >= TRACE_MS || here())) trace = null;
      return dead || hidden || stopped ? null : trace;
    },
    // this window's text grid on the desktop, or null
    grid: () => win?.grid ?? null,
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    // /cat and the pointer. True when it was passed on; false when the cat is elsewhere (pet, play,
    // treat, nap, wake and the pointer act only where it is) or the input was refused.
    interact: guard((action, args = {}) => {
      switch (action) {
        case "off":
          hidden = true;
          sendLedges();
          notify();
          return true;
        case "on":
          hidden = false;
          link?.send("ledges", ledges ?? { ledges: [], keepOut: [] });
          notify();
          return true;
        case "come":
          link?.send("command", { name: "come" });
          return Boolean(link);
        case "name": {
          const name = sanitizeName(args.name);
          if (!name || !link) return false;
          link.send("command", { name: "name", arg: name });
          setNameForSenses(name);
          return true;
        }
        default:
          if (!link || !here()) return false;
          if (POINTER.has(action)) link.send("pointer", { action, ...cellToPx(args) });
          else if (COMMANDS.has(action)) link.send("command", { name: action });
          else return false;
          return true;
      }
    }, false),
    // the keeper's last status, holding meaning the cat is in this window:
    // { holding, behavior, inner, mode, room: { id, title } | null, hidden, dead }
    status() {
      const s = lastStatus ?? {};
      return { holding: here(), behavior: s.behavior ?? null, inner: s.inner ?? peekPet(petPath(env), now()), mode, room: s.room ?? null, hidden, dead };
    },
    stop() {
      if (stopped) return;
      stopped = true;
      teardown();
      notify();
    },
  };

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

// What the cat looks like now, or null when this window doesn't show it.
export function useCatRender(rt) {
  return useSyncExternalStore(rt ? rt.subscribe : noSubscribe, rt ? rt.render : nothing);
}
